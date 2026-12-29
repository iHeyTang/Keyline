import { useEffect, useMemo, useRef, useState } from "react";
import { Button } from "../../packages/ui/index.js";
import { isRepositoryMaintenanceApproval } from "../../packages/agent/protocol.ts";
import type {
  AgentProfile,
  ApprovalRequest,
  DecisionOption,
} from "../../packages/agent/protocol.ts";
import {
  APPROVAL_ACTION_KIND_LABELS,
  CUSTOM_DECISION_OPTION_ID,
  approvalDraftState,
  extractApprovalDetailSummary,
  formatApprovalDisplayTitle,
  formatApprovalTabLabel,
  formatBrowserUploadBytes,
  isBrowserFileUploadApproval,
  isBrowserFormSubmitApproval,
  isRejectApprovalOption,
  orderDecisionChoicesForList,
  resolveApprovalOptions,
  shouldHideApprovalSummaryInExplainBlock,
  type ApprovalDetailSummary,
  type ApprovalResolveExtra,
  type ApprovalResolveOutcome,
} from "../shared/approval-presentation.ts";
import { createImeCompositionGuard } from "../shared/ime-guard";
import { AgentFileGlyph } from "./AgentGlyph";
import "./styles/outgoing-approval.css";
import { ApprovalExternalUrlLink, ApprovalRichText } from "./ApprovalRichText";
import { SecretBlindInputForm } from "./SecretBlindInputForm";
import { useI18n } from "../shared/i18n";

const APPROVAL_ACTION_KIND_EN: Record<ApprovalRequest["actionKind"], string> = {
  destructive_command: "Command Execution",
  outside_cwd_write: "External File Write",
  system_change: "System & Permissions",
  extension_write: "Extension Config",
  schedule_write: "Schedule Change",
  owner_escalation: "Matter Decision",
  tool_publish: "Tool Publish",
  plan_approval: "Plan Review",
  budget_override: "Budget Override",
  external_send: "External Send",
  cross_channel_history: "Cross-Channel History",
  browser_takeover: "Browser Takeover",
  secret_input: "Secret Input",
  capability_grant: "Capability Grant",
};

export function ApprovalReviewReason({ reason }: { reason?: string }) {
  const { tr } = useI18n();
  if (!reason) return null;
  return (
    <div className="pp-approval-explain-box" data-keyline-selectable="">
      <span className="pp-approval-explain-title">{tr("为什么需要你确认", "Why your approval is needed")}</span>
      <p className="pp-approval-dock-summary">{reason}</p>
    </div>
  );
}

export function ApprovalDetailBlock({
  approval,
  meta: providedMeta,
  compact = false,
  showReviewReason = true,
  onOpenLink,
}: {
  approval: ApprovalRequest;
  meta?: ApprovalDetailSummary;
  compact?: boolean;
  showReviewReason?: boolean;
  onOpenLink?: (href: string) => void;
}) {
  const { tr, locale } = useI18n();
  const meta = useMemo(
    () => providedMeta ?? extractApprovalDetailSummary(approval),
    [approval, providedMeta, locale],
  );
  const [copied, setCopied] = useState(false);
  const repositoryMaintenance = isRepositoryMaintenanceApproval(approval);

  useEffect(() => {
    setCopied(false);
  }, [approval.id]);

  const interceptionReason = meta.reviewEscalationReason && meta.interceptionReason?.includes(meta.reviewEscalationReason)
    ? undefined
    : meta.interceptionReason;
  const hasExplainBlock = Boolean(
    interceptionReason
    || meta.riskSignals.length > 0
    || (meta.aiExplanation && (meta.aiExplanation.status === "pending" || Boolean(meta.aiExplanation.whatItDoes))),
  );

  const hasDetail = Boolean(
    hasExplainBlock
    || (showReviewReason && meta.reviewEscalationReason)
    || meta.command
    || meta.cwd
    || meta.paths.length > 0
    || meta.networkHost
    || meta.elicitationUrl
    || meta.toolName
    || (meta.reason && meta.reason !== approval.summary)
    || meta.toolInput
    || (approval.actionKind === "cross_channel_history" && (meta.requestedPlatform || meta.query))
    || (approval.actionKind === "extension_write" && meta.extensionId)
    || approval.actionKind === "browser_takeover"
    || (approval.actionKind === "secret_input" && Boolean(meta.secretInput))
    || (approval.actionKind === "capability_grant" && Boolean(meta.capabilityGrant))
    || Boolean(meta.browserFileUpload),
  );
  if (!hasDetail) return null;

  const handleOpenEmbeddedBrowser = () => {
    window.dispatchEvent(new CustomEvent("keyline:open-browser-tab", {
      detail: {
        tabId: meta.browserTabId,
        rootTaskId: approval.rootTaskId,
        taskId: approval.taskId,
        channelId: approval.channelId,
        agentId: approval.agentId,
      },
    }));
  };

  const handleCopyCommand = () => {
    if (!meta.command || !navigator.clipboard) return;
    void navigator.clipboard.writeText(meta.command).then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    }).catch(() => {});
  };

  const maxVisiblePaths = compact ? 4 : 8;

  const aiReady = meta.aiExplanation?.status === "ready" && Boolean(meta.aiExplanation.whatItDoes);
  const aiPending = meta.aiExplanation?.status === "pending";

  return (
    <div className="pp-approval-detail-box" data-compact={compact || undefined} data-keyline-selectable="">
      {showReviewReason && <ApprovalReviewReason reason={meta.reviewEscalationReason} />}
      {hasExplainBlock && (
        <div className="pp-approval-explain-box" data-compact={compact || undefined}>
          <div className="pp-approval-explain-head">
            <span className="pp-approval-explain-title">{tr("脚本解读", "Script Summary")}</span>
            {aiPending && (
              <span className="pp-approval-explain-status is-pending">{tr("AI 深度解读中…", "AI analyzing…")}</span>
            )}
            {aiReady && (
              <span className="pp-approval-explain-status is-ready">{tr("AI 解读", "AI Summary")}</span>
            )}
          </div>

          <div className="pp-approval-explain-rows">
            {aiReady ? (
              <>
                <div className="pp-approval-explain-row">
                  <span className="pp-approval-explain-key">{tr("做什么", "What it does")}</span>
                  <span className="pp-approval-explain-val">{meta.aiExplanation!.whatItDoes}</span>
                </div>
                {meta.aiExplanation!.impact && (
                  <div className="pp-approval-explain-row">
                    <span className="pp-approval-explain-key">{tr("影响风险", "Impact & risk")}</span>
                    <span className="pp-approval-explain-val">{meta.aiExplanation!.impact}</span>
                  </div>
                )}
                {meta.aiExplanation!.checkFocus && (
                  <div className="pp-approval-explain-row">
                    <span className="pp-approval-explain-key">{tr("核对重点", "Check carefully")}</span>
                    <span className="pp-approval-explain-val">{meta.aiExplanation!.checkFocus}</span>
                  </div>
                )}
              </>
            ) : (
              meta.instantSummary && (
                <div className="pp-approval-explain-row">
                  <span className="pp-approval-explain-key">{tr("做什么", "What it does")}</span>
                  <span className="pp-approval-explain-val">{meta.instantSummary}</span>
                </div>
              )
            )}
            {interceptionReason && (
              <div className="pp-approval-explain-row is-reason">
                <span className="pp-approval-explain-key">{tr("拦截原因", "Why intercepted")}</span>
                <span className="pp-approval-explain-val">{interceptionReason}</span>
              </div>
            )}
          </div>

          {meta.riskSignals.length > 0 && (
            <div className="pp-approval-signal-list">
              {meta.riskSignals.map((sig, idx) => (
                <span key={`${sig.tone}-${idx}`} className={`pp-approval-signal-chip is-${sig.tone}`}>
                  {sig.label}
                </span>
              ))}
            </div>
          )}
        </div>
      )}

      {meta.command && (
        <div className="pp-approval-detail-section">
          <div className="pp-approval-detail-label-row">
            <span className="pp-approval-detail-label">{repositoryMaintenance
              ? tr("固定本地测试命令", "Fixed local test command") : tr("执行命令", "Command")}</span>
            <button type="button" className="pp-text-link" onClick={handleCopyCommand}>
              {copied ? tr("已复制", "Copied") : tr("复制命令", "Copy command")}
            </button>
          </div>
          <pre className="pp-approval-code-block">{meta.command}</pre>
        </div>
      )}

      {meta.browserFileUpload && (
        <div className="pp-approval-upload-manifest" data-keyline-selectable="">
          {meta.browserFileUpload.reapprovalReason && (
            <div className="pp-approval-upload-warn" role="status">
              {tr(
                "注意：审批期间{reason}，请核对最新目标与全部文件后再确认。",
                "Notice: {reason} during approval. Verify the updated destination and all files before confirming.",
                { reason: meta.browserFileUpload.reapprovalReason },
              )}
            </div>
          )}
          {meta.browserFileUpload.destinationOrigin && (
            <div className="pp-approval-detail-row">
              <span className="pp-approval-detail-label">{tr("目标网站", "Destination")}</span>
              <span className="pp-mono pp-approval-path">{meta.browserFileUpload.destinationOrigin}</span>
            </div>
          )}
          {meta.browserFileUpload.destinationUrl
            && meta.browserFileUpload.destinationUrl !== meta.browserFileUpload.destinationOrigin && (
            <div className="pp-approval-detail-row">
              <span className="pp-approval-detail-label">{tr("当前页面", "Page URL")}</span>
              <span className="pp-mono pp-approval-path">{meta.browserFileUpload.destinationUrl}</span>
            </div>
          )}
          {meta.browserFileUpload.formActionOrigin
            && meta.browserFileUpload.formActionOrigin !== meta.browserFileUpload.destinationOrigin && (
            <div className="pp-approval-detail-row">
              <span className="pp-approval-detail-label">{tr("提交目标", "Form target")}</span>
              <span className="pp-mono pp-approval-path pp-approval-upload-cross-origin">
                {meta.browserFileUpload.formActionOrigin}
              </span>
            </div>
          )}
          {(meta.browserFileUpload.elementLabel || meta.browserFileUpload.ref) && (
            <div className="pp-approval-detail-row">
              <span className="pp-approval-detail-label">{tr("上传控件", "Upload control")}</span>
              <span>
                {meta.browserFileUpload.elementLabel ? `「${meta.browserFileUpload.elementLabel}」` : tr("文件上传控件", "File input")}
                {meta.browserFileUpload.ref ? ` (${meta.browserFileUpload.ref})` : ""}
              </span>
            </div>
          )}
          {meta.browserFileUpload.files.length > 0 && (
            <div className="pp-approval-detail-section">
              <div className="pp-approval-detail-label-row">
                <span className="pp-approval-detail-label">
                  {tr(
                    "待上传本地文件（共 {count} 个{total}）",
                    "Local files to upload ({count} total{total})",
                    {
                      count: meta.browserFileUpload.files.length,
                      total: meta.browserFileUpload.totalBytes !== undefined
                        ? tr("，总计 {size}", ", {size}", { size: formatBrowserUploadBytes(meta.browserFileUpload.totalBytes) })
                        : "",
                    },
                  )}
                </span>
              </div>
              <ol className="pp-approval-upload-list" aria-label={tr("待上传本地文件清单", "Files to upload")}>
                {meta.browserFileUpload.files.map((file, idx) => (
                  <li key={`${idx}:${file.path}`} className="pp-approval-upload-item">
                    <span className="pp-approval-upload-idx pp-mono">{idx + 1}.</span>
                    <div className="pp-approval-upload-file-body">
                      <span className="pp-mono pp-approval-path">{file.path}</span>
                      {file.size !== undefined && (
                        <span className="pp-approval-upload-size pp-mono">
                          {formatBrowserUploadBytes(file.size)} ({file.size} B)
                        </span>
                      )}
                    </div>
                  </li>
                ))}
              </ol>
            </div>
          )}
        </div>
      )}

      {meta.networkHost && !meta.browserFileUpload && (
        <div className="pp-approval-detail-row">
          <span className="pp-approval-detail-label">{tr("目标主机", "Target host")}</span>
          <span className="pp-mono pp-approval-path">{meta.networkHost}</span>
        </div>
      )}

      {meta.elicitationUrl && (
        <div className="pp-approval-detail-row">
          <span className="pp-approval-detail-label">{tr("授权链接", "Auth link")}</span>
          <ApprovalExternalUrlLink
            url={meta.elicitationUrl}
            className="pp-mono pp-approval-path"
            onOpenLink={onOpenLink}
          />
        </div>
      )}

      {meta.cwd && (
        <div className="pp-approval-detail-row">
          <span className="pp-approval-detail-label">{tr("工作目录", "Working dir")}</span>
          <span className="pp-mono pp-approval-path">{meta.cwd}</span>
        </div>
      )}

      {meta.paths.length > 0 && (
        <div className="pp-approval-detail-row">
          <span className="pp-approval-detail-label">{tr("涉及路径", "Paths")}</span>
          <div className="pp-approval-path-list">
            {meta.paths.slice(0, maxVisiblePaths).map((p) => (
              <span key={p} className="pp-mono pp-approval-path">{p}</span>
            ))}
            {meta.paths.length > maxVisiblePaths && (
              <span className="pp-mono">{tr("…等共 {count} 项", "… {count} total", { count: meta.paths.length })}</span>
            )}
          </div>
        </div>
      )}

      {approval.actionKind === "cross_channel_history" && meta.requestedPlatform && (
        <div className="pp-approval-detail-row">
          <span className="pp-approval-detail-label">{tr("目标渠道", "Channel")}</span>
          <span>{meta.requestedPlatform}</span>
        </div>
      )}

      {approval.actionKind === "cross_channel_history" && meta.query && (
        <div className="pp-approval-detail-row">
          <span className="pp-approval-detail-label">{tr("检索词", "Query")}</span>
          <span className="pp-mono pp-approval-path">{meta.query}</span>
        </div>
      )}

      {approval.actionKind === "extension_write" && meta.extensionId && (
        <div className="pp-approval-detail-row">
          <span className="pp-approval-detail-label">{tr("目标扩展", "Extension")}</span>
          <span className="pp-mono pp-approval-path">{meta.extensionId}</span>
        </div>
      )}

      {approval.actionKind === "browser_takeover" && (
        <>
          {meta.browserTitle && (
            <div className="pp-approval-detail-row">
              <span className="pp-approval-detail-label">{tr("当前网页", "Page title")}</span>
              <span>{meta.browserTitle}</span>
            </div>
          )}
          {meta.browserUrl && (
            <div className="pp-approval-detail-row">
              <span className="pp-approval-detail-label">{tr("页面地址", "Page URL")}</span>
              <ApprovalExternalUrlLink
                url={meta.browserUrl}
                className="pp-mono pp-approval-path"
                onOpenLink={onOpenLink}
              />
            </div>
          )}
          <div className="pp-approval-detail-row">
            <span className="pp-approval-detail-label">{tr("快捷接管", "Quick takeover")}</span>
            <button type="button" className="pp-text-link" onClick={handleOpenEmbeddedBrowser}>
              {tr("在内置浏览器中打开 ↗", "Open in built-in browser ↗")}
            </button>
          </div>
        </>
      )}

      {approval.actionKind === "secret_input" && meta.secretInput && (
        <>
          <div className="pp-approval-detail-row">
            <span className="pp-approval-detail-label">
              {meta.secretInput.targetKind === "ephemeral_secret" ? tr("使用方式", "Usage") : tr("写入目标", "Destination")}
            </span>
            <span className="pp-mono pp-approval-path">{meta.secretInput.targetSummary}</span>
          </div>
          <div className="pp-approval-detail-row">
            <span className="pp-approval-detail-label">
              {meta.secretInput.targetKind === "ephemeral_secret" ? tr("输入字段", "Input fields") : tr("配置字段", "Config fields")}
            </span>
            <span>{meta.secretInput.fields.map((f) => f.label).join(tr("、", ", "))}</span>
          </div>
        </>
      )}

      {approval.actionKind === "capability_grant" && meta.capabilityGrant && (
        <>
          <div className="pp-approval-detail-row">
            <span className="pp-approval-detail-label">{tr("申请权限", "Permission")}</span>
            <span>
              {meta.capabilityGrant.capabilityLabel}
              {meta.capabilityGrant.requestedToolTitle ? ` · ${meta.capabilityGrant.requestedToolTitle}` : ""}
            </span>
          </div>
          {meta.capabilityGrant.capabilityDescription && (
            <div className="pp-approval-detail-row">
              <span className="pp-approval-detail-label">{tr("权限范围", "Scope")}</span>
              <span>
                <ApprovalRichText text={meta.capabilityGrant.capabilityDescription} onOpenLink={onOpenLink} />
                {tr("（可随时在伙伴设置中关闭）", " (can be turned off anytime in Partner settings)")}
              </span>
            </div>
          )}
          {meta.capabilityGrant.nextStep && (
            <div className="pp-approval-detail-row">
              <span className="pp-approval-detail-label">{tr("开通后继续", "Next step")}</span>
              <span><ApprovalRichText text={meta.capabilityGrant.nextStep} onOpenLink={onOpenLink} /></span>
            </div>
          )}
        </>
      )}

      {meta.toolName && !meta.command && !meta.browserFileUpload && (
        <div className="pp-approval-detail-row">
          <span className="pp-approval-detail-label">{tr("调用工具", "Tool")}</span>
          <span className="pp-mono">{meta.toolName}</span>
        </div>
      )}

      {meta.reason && meta.reason !== approval.summary && meta.reason !== meta.reviewEscalationReason && approval.actionKind !== "browser_takeover" && (
        <div className="pp-approval-detail-row">
          <span className="pp-approval-detail-label">{tr("申请说明", "Reason")}</span>
          <span><ApprovalRichText text={meta.reason} onOpenLink={onOpenLink} /></span>
        </div>
      )}

      {meta.toolInput && (!meta.command || repositoryMaintenance) && (
        <div className="pp-approval-detail-section">
          <span className="pp-approval-detail-label">{repositoryMaintenance
            ? tr("维护任务说明", "Maintenance instructions") : tr("工具参数", "Tool input")}</span>
          <pre className="pp-approval-code-block">{meta.toolInput}</pre>
        </div>
      )}
    </div>
  );
}

export function ApprovalMessageDraft({
  text, fallback, files, empty, busy, onChange, onOpenLink,
}: {
  text: string;
  fallback: string;
  files?: string[];
  empty: boolean;
  busy: boolean;
  onChange: (text: string) => void;
  onOpenLink?: (href: string) => void;
}) {
  const { tr } = useI18n();
  const [editing, setEditing] = useState(false);
  const label = tr("即将发送的外部正文", "Outgoing message");
  return (
    <div className="pp-decision-draft-box pp-approval-detail-section">
      <div className="pp-approval-detail-label-row">
        <span className="pp-approval-detail-label">{tr("待发送正文", "Message")}</span>
        <button
          type="button"
          className="pp-text-link"
          disabled={busy || (editing && empty)}
          aria-label={editing ? tr("完成编辑", "Done editing") : tr("编辑发送正文", "Edit message")}
          onClick={() => setEditing(!editing)}
        >
          {editing ? tr("完成", "Done") : tr("编辑", "Edit")}
        </button>
      </div>
      {editing ? (
        <textarea
          autoFocus
          aria-label={label}
          aria-invalid={empty}
          className="keyline-input pp-decision-note-input"
          rows={3}
          value={text}
          disabled={busy}
          onChange={(e) => onChange(e.target.value)}
          style={{ width: "100%", resize: "vertical", fontFamily: "inherit", lineHeight: 1.5 }}
        />
      ) : (
        <p className="pp-approval-dock-summary" data-keyline-selectable="">
          <ApprovalRichText text={text.trim() || (files?.length ? "" : fallback)} onOpenLink={onOpenLink} />
        </p>
      )}
      {!!files?.length && (
        <ul className="pp-draft-files" aria-label={tr("附件", "Attachments")}>
          {files.map((file, index) => <li key={index}><AgentFileGlyph size={15} /><span>{file}</span></li>)}
        </ul>
      )}
      {empty && <span role="alert">{tr("请输入发送正文，或取消发送。", "Enter a message or cancel sending.")}</span>}
    </div>
  );
}

export function ComposerApprovalDock({
  approvals,
  agentsById,
  focusedApprovalId,
  onConsumeFocusedApproval,
  onResolve,
  onSecretSubmitted,
  onOpenLink,
  contextTitle,
  hideSecretSummary = true,
  showAgentBadge = false,
  className,
}: {
  approvals: ApprovalRequest[];
  agentsById: Map<string, AgentProfile>;
  focusedApprovalId?: string | null;
  onConsumeFocusedApproval?: () => void;
  onResolve: (
    approvalId: string,
    status: "approved" | "rejected",
    chosenOptionId?: string,
    note?: string,
    extra?: ApprovalResolveExtra,
  ) => Promise<ApprovalResolveOutcome | void> | void;
  onSecretSubmitted?: () => Promise<void> | void;
  onOpenLink?: (href: string) => void;
  contextTitle?: string | null;
  hideSecretSummary?: boolean;
  showAgentBadge?: boolean;
  className?: string;
}) {
  const { tr, locale, isEn } = useI18n();
  const [activeId, setActiveId] = useState<string>("");
  const [collapsed, setCollapsed] = useState(false);
  const [notesById, setNotesById] = useState<Record<string, string>>({});
  const [rememberById, setRememberById] = useState<Record<string, boolean>>({});
  const [draftText, setDraftText] = useState("");
  const [busyId, setBusyId] = useState<string | null>(null);
  const [busyOptionId, setBusyOptionId] = useState<string | null>(null);
  const [submitError, setSubmitError] = useState("");
  const [otherFocused, setOtherFocused] = useState(false);
  const prevCountRef = useRef(0);
  const noteInputRef = useRef<HTMLInputElement | null>(null);
  const noteImeRef = useRef(createImeCompositionGuard());

  // Auto-expand when approvals transition from empty to non-empty.
  useEffect(() => {
    if (prevCountRef.current === 0 && approvals.length > 0) {
      setCollapsed(false);
    }
    prevCountRef.current = approvals.length;
  }, [approvals.length]);

  // Honor explicit focus requests (e.g., jumping from Inbox to an exact approval).
  useEffect(() => {
    if (!focusedApprovalId) return;
    const match = approvals.find((ap) => ap.id === focusedApprovalId);
    if (!match) return;
    setActiveId(match.id);
    setCollapsed(false);
    onConsumeFocusedApproval?.();
  }, [approvals, focusedApprovalId, onConsumeFocusedApproval]);

  const current = useMemo(() => {
    if (approvals.length === 0) return undefined;
    return approvals.find((ap) => ap.id === activeId) ?? approvals[0];
  }, [activeId, approvals]);

  const currentIndex = useMemo(
    () => (current ? approvals.findIndex((ap) => ap.id === current.id) : -1),
    [approvals, current],
  );

  const meta = useMemo(
    () => (current ? extractApprovalDetailSummary(current) : undefined),
    [current, locale],
  );

  useEffect(() => {
    setDraftText(meta?.initialDraftText ?? "");
    setSubmitError("");
    setOtherFocused(false);
  }, [current?.id, meta?.initialDraftText]);

  useEffect(() => {
    if (!collapsed && meta?.shouldRenderChoiceList && !(current?.options?.length)) {
      noteInputRef.current?.focus();
    }
  }, [collapsed, current?.id, current?.options?.length, meta?.shouldRenderChoiceList]);

  if (!current || !meta) return null;

  const note = notesById[current.id] ?? "";
  const rememberPreference = rememberById[current.id] ?? false;
  const setNote = (val: string) => {
    setNotesById((prev) => ({ ...prev, [current.id]: val }));
  };
  const setRememberPreference = (checked: boolean) => {
    setRememberById((prev) => ({ ...prev, [current.id]: checked }));
  };
  const clearCurrentDraft = () => {
    setNotesById((prev) => {
      if (!(current.id in prev)) return prev;
      const next = { ...prev };
      delete next[current.id];
      return next;
    });
    setRememberById((prev) => {
      if (!(current.id in prev)) return prev;
      const next = { ...prev };
      delete next[current.id];
      return next;
    });
  };

  const busy = busyId === current.id;
  const agent = agentsById.get(current.agentId);
  const rawKindLabel = APPROVAL_ACTION_KIND_LABELS[current.actionKind];
  const kindLabel = isRepositoryMaintenanceApproval(current)
    ? tr("仓库维护授权", "Repository maintenance approval")
    : isEn
      ? (APPROVAL_ACTION_KIND_EN[current.actionKind] ?? rawKindLabel ?? tr("操作审批", "Action Approval"))
      : (rawKindLabel ?? tr("操作审批", "Action Approval"));
  const displayTitle = formatApprovalDisplayTitle(current, { contextTitle });
  const orderedOptions = resolveApprovalOptions(current);
  const singleOutgoing = meta.isConnectorExternalSend && approvals.length === 1;
  const choiceListOptions = meta.shouldRenderChoiceList
    ? orderDecisionChoicesForList(current.options ?? [], meta.recommendedOptionId)
    : [];
  const hasChoiceList = meta.shouldRenderChoiceList;
  const summaryText = meta.isConnectorExternalSend && meta.initialDraftText
    ? meta.initialDraftText
    : current.summary;
  const hideSummaryInExplainBlock = shouldHideApprovalSummaryInExplainBlock(current, meta, summaryText);

  const draft = approvalDraftState(meta, draftText, note);
  const handleChoose = async (opt: DecisionOption) => {
    if (busy || (draft.empty && !isRejectApprovalOption(opt))) return;
    setBusyId(current.id);
    setBusyOptionId(opt.id);
    setSubmitError("");
    const isReject = isRejectApprovalOption(opt);
    const resolvedNote = hasChoiceList || (isReject && meta.isConnectorExternalSend) ? undefined : draft.note;
    const extra: ApprovalResolveExtra = {
      inlineError: true,
      ...(meta.canRememberPreference && rememberPreference ? { rememberPreference: true } : {}),
    };
    try {
      const outcome = await onResolve(
        current.id,
        isReject ? "rejected" : "approved",
        opt.id,
        resolvedNote,
        extra,
      );
      if (outcome && typeof outcome === "object" && "ok" in outcome && !outcome.ok) {
        setSubmitError(outcome.error || tr("提交审批失败，请稍后重试。", "Failed to submit approval. Please try again."));
        return;
      }
      clearCurrentDraft();
      setSubmitError("");
    } catch (failure) {
      setSubmitError(
        failure instanceof Error && failure.message
          ? failure.message
          : (typeof failure === "string" && failure.trim()
            ? failure.trim()
            : tr("提交审批失败，请稍后重试。", "Failed to submit approval. Please try again.")),
      );
    } finally {
      setBusyId((prev) => (prev === current.id ? null : prev));
      setBusyOptionId(null);
    }
  };

  const handleCustomDecision = async () => {
    const customText = note.trim();
    if (busy || !customText || !meta.supportsCustomDecision) return;
    setBusyId(current.id);
    setBusyOptionId(CUSTOM_DECISION_OPTION_ID);
    setSubmitError("");
    const extra: ApprovalResolveExtra = {
      inlineError: true,
      ...(meta.canRememberPreference && rememberPreference ? { rememberPreference: true } : {}),
    };
    try {
      const outcome = await onResolve(
        current.id,
        "approved",
        CUSTOM_DECISION_OPTION_ID,
        customText,
        extra,
      );
      if (outcome && typeof outcome === "object" && "ok" in outcome && !outcome.ok) {
        setSubmitError(outcome.error || tr("提交拍板失败，请稍后重试。", "Failed to submit decision. Please try again."));
        return;
      }
      clearCurrentDraft();
      setSubmitError("");
    } catch (failure) {
      setSubmitError(
        failure instanceof Error && failure.message
          ? failure.message
          : (typeof failure === "string" && failure.trim()
            ? failure.trim()
            : tr("提交拍板失败，请稍后重试。", "Failed to submit decision. Please try again.")),
      );
    } finally {
      setBusyId((prev) => (prev === current.id ? null : prev));
      setBusyOptionId(null);
    }
  };

  const badges = (
    <div className="pp-approval-dock-pills">
      <span className="pp-approval-pill is-warn">{kindLabel}</span>
      {meta.reversibilityLabel && (
        <span className={meta.reversibility === "one_way" ? "pp-approval-pill is-warn" : "pp-approval-pill"}>
          {meta.reversibilityLabel}
        </span>
      )}
      {showAgentBadge && agent && (
        <span className="pp-approval-pill">{agent.name}</span>
      )}
      {meta.engineLabel && (
        <span className="pp-approval-pill is-mono">{meta.engineLabel}</span>
      )}
    </div>
  );

  return (
    <section
      className={className ? `pp-composer-approval-dock ${className}` : "pp-composer-approval-dock"}
      data-outgoing={meta.isConnectorExternalSend || undefined}
      data-collapsed={collapsed || undefined}
      aria-label={tr("待处理审批", "Pending approvals")}
    >
      <div className="pp-approval-dock-bar">
        {singleOutgoing && !collapsed ? badges : (
          <div className="pp-approval-dock-tabs" role="tablist" aria-label={tr("审批页签", "Approval tabs")}>
            {approvals.map((ap, idx) => {
              const isActive = ap.id === current.id;
              const tab = formatApprovalTabLabel(ap, { contextTitle });
              return (
                <button
                  key={ap.id}
                  type="button"
                  role="tab"
                  className="pp-approval-dock-tab"
                  aria-selected={isActive}
                  title={tab.tooltip}
                  onClick={() => {
                    setActiveId(ap.id);
                    setCollapsed(false);
                  }}
                >
                  <span className="pp-dot" data-state="warn" aria-hidden="true" />
                  {approvals.length > 1 && (
                    <span className="pp-approval-dock-tab-idx">{idx + 1}</span>
                  )}
                  <span className="pp-approval-dock-tab-label">{tab.tabLabel}</span>
                </button>
              );
            })}
          </div>
        )}

        <div className="pp-approval-dock-controls">
          {approvals.length > 1 && (
            <span
              className="pp-approval-dock-count pp-mono"
              aria-label={tr("第 {current} 项，共 {total} 项", "{current} of {total}", {
                current: currentIndex + 1,
                total: approvals.length,
              })}
            >
              {currentIndex + 1}/{approvals.length}
            </span>
          )}
          <button
            type="button"
            className="pp-approval-dock-toggle"
            aria-expanded={!collapsed}
            title={collapsed ? tr("展开审批详情", "Expand approval details") : tr("折叠审批面板", "Collapse approval panel")}
            onClick={() => setCollapsed((v) => !v)}
          >
            <span>{collapsed ? tr("展开", "Expand") : tr("收起", "Collapse")}</span>
            <svg
              width="12"
              height="12"
              viewBox="0 0 12 12"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
              data-rotated={collapsed ? "true" : undefined}
            >
              <path d="m3 4.5 3 3 3-3" />
            </svg>
          </button>
        </div>
      </div>

      {!collapsed && (
        <div
          className="pp-approval-dock-panel"
          role={singleOutgoing ? undefined : "tabpanel"}
          data-secret={current.actionKind === "secret_input" ? "true" : undefined}
          data-has-choices={hasChoiceList ? "true" : undefined}
        >
          <div className="pp-approval-dock-scroll" data-keyline-selectable="">
            <div className="pp-approval-dock-heading">
              {!singleOutgoing && badges}
              <div className="pp-approval-dock-title">{displayTitle}</div>
            </div>

            <ApprovalReviewReason reason={meta.reviewEscalationReason} />

            {meta.recommendation && (
              <div className="pp-decision-recommendation">
                <span className="pp-decision-rec-kicker">{tr("推荐建议", "Recommendation")}</span>
                <span className="pp-decision-rec-text">
                  <ApprovalRichText text={meta.recommendation} onOpenLink={onOpenLink} />
                </span>
              </div>
            )}

            {meta.isConnectorExternalSend ? (
              <ApprovalMessageDraft
                key={current.id}
                text={draftText}
                fallback={summaryText ?? ""}
                files={meta.outboundFileNames}
                empty={draft.empty}
                busy={busy}
                onChange={setDraftText}
                onOpenLink={onOpenLink}
              />
            ) : (
              summaryText
              && !hideSummaryInExplainBlock
              && !(isBrowserFileUploadApproval(current) && Boolean(meta.browserFileUpload?.files.length))
              && !(current.actionKind === "secret_input" && meta.secretInput && hideSecretSummary) && (
                <p className="pp-approval-dock-summary">
                  {isBrowserFormSubmitApproval(current) || isBrowserFileUploadApproval(current)
                    ? summaryText
                    : <ApprovalRichText text={summaryText} onOpenLink={onOpenLink} />}
                </p>
              )
            )}

            {current.actionKind === "secret_input" && meta.secretInput ? (
              <SecretBlindInputForm
                approval={current}
                secretMeta={meta.secretInput}
                compact
                onSubmitted={onSecretSubmitted}
                onCancel={() => onResolve(current.id, "rejected", "cancel", undefined, { inlineError: true })}
                onOpenLink={onOpenLink}
              />
            ) : (
              <ApprovalDetailBlock approval={current} meta={meta} compact showReviewReason={false} onOpenLink={onOpenLink} />
            )}

            {current.attempted && current.attempted.length > 0 && (
              <details className="pp-decision-attempted">
                <summary>
                  {tr(
                    "负责人已尝试 {count} 次排查恢复",
                    current.attempted.length === 1
                      ? "Owner attempted 1 recovery step"
                      : "Owner attempted {count} recovery steps",
                    { count: current.attempted.length },
                  )}
                </summary>
                <ul>
                  {current.attempted.map((item, idx) => (
                    <li key={idx}><ApprovalRichText text={item} onOpenLink={onOpenLink} /></li>
                  ))}
                </ul>
              </details>
            )}
          </div>

          {hasChoiceList && (
            <div className="pp-approval-dock-choices">
              <div className="pp-decision-choice-list" role="group" aria-label={tr("可选方案", "Available options")}>
                {choiceListOptions.map((opt) => {
                  const isRec = opt.id === meta.recommendedOptionId;
                  const isReject = isRejectApprovalOption(opt);
                  const isThisOptionBusy = busy && busyOptionId === opt.id;
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      className="pp-decision-choice-item"
                      data-recommended={isRec ? "true" : undefined}
                      data-destructive={isReject ? "true" : undefined}
                      disabled={busy || (draft.empty && !isRejectApprovalOption(opt))}
                      onClick={() => { void handleChoose(opt); }}
                    >
                      <span className="pp-decision-choice-head">
                        <span className="pp-decision-choice-label">
                          {isThisOptionBusy ? tr("提交中…", "Submitting…") : opt.label}
                        </span>
                        {isRec && <span className="pp-decision-rec-pill">{tr("推荐", "Recommended")}</span>}
                      </span>
                      {opt.description && (
                        <span className="pp-decision-choice-desc">{opt.description}</span>
                      )}
                    </button>
                  );
                })}

                {meta.supportsCustomDecision && (
                  <div
                    className="pp-decision-choice-item pp-decision-other-item"
                    data-active={(otherFocused || Boolean(note.trim())) ? "true" : undefined}
                    data-disabled={busy ? "true" : undefined}
                    onClick={() => {
                      if (!busy) noteInputRef.current?.focus();
                    }}
                  >
                    <span className="pp-decision-choice-head">
                      <span className="pp-decision-choice-label">{tr("其他", "Other")}</span>
                      {!otherFocused && !note.trim() && (
                        <span className="pp-decision-other-hint">{tr("按自己的想法填写", "Write your own answer")}</span>
                      )}
                    </span>
                    <div className="pp-decision-other-row">
                      <input
                        ref={noteInputRef}
                        type="text"
                        className="pp-decision-other-input"
                        value={note}
                        disabled={busy}
                        placeholder={tr("输入你的想法或要求，回车即可提交…", "Type your thoughts or instructions, press Enter to submit…")}
                        onFocus={() => setOtherFocused(true)}
                        onBlur={() => {
                          noteImeRef.current.onBlur();
                          setOtherFocused(false);
                        }}
                        onCompositionStart={() => noteImeRef.current.onCompositionStart()}
                        onCompositionEnd={(e) => noteImeRef.current.onCompositionEnd(e)}
                        onKeyDown={(e) => {
                          if (e.key !== "Enter") return;
                          if (noteImeRef.current.shouldIgnoreKeyDown(e)) return;
                          if (!note.trim() || busy) return;
                          e.preventDefault();
                          void handleCustomDecision();
                        }}
                        onChange={(e) => setNote(e.target.value)}
                      />
                      {(otherFocused || Boolean(note.trim())) && (
                        <button
                          type="button"
                          className="pp-btn-primary pp-decision-other-submit"
                          disabled={busy || !note.trim()}
                          onMouseDown={(e) => { e.preventDefault(); }}
                          onClick={(e) => {
                            e.stopPropagation();
                            void handleCustomDecision();
                          }}
                        >
                          {busy && busyOptionId === CUSTOM_DECISION_OPTION_ID
                            ? tr("提交中…", "Submitting…")
                            : tr("提交", "Submit")}
                        </button>
                      )}
                    </div>
                  </div>
                )}
              </div>
            </div>
          )}

          {submitError && (
            <div className="pp-approval-dock-error" role="alert">
              <span className="pp-approval-dock-error-text">{submitError}</span>
              <button
                type="button"
                className="pp-approval-dock-error-close"
                aria-label={tr("关闭错误提示", "Dismiss error")}
                onClick={() => setSubmitError("")}
              >
                ×
              </button>
            </div>
          )}

          {!(current.actionKind === "secret_input" && meta.secretInput) && (!hasChoiceList || meta.canRememberPreference) && (
            <div className={hasChoiceList ? "pp-approval-dock-footer is-remember-only" : "pp-approval-dock-footer"}>
              {hasChoiceList ? (
                <label className="pp-decision-remember-row">
                  <input
                    type="checkbox"
                    checked={rememberPreference}
                    disabled={busy}
                    onChange={(e) => setRememberPreference(e.target.checked)}
                  />
                  <span>{tr("记住我的选择，以后同类情况默认按此处理", "Remember my choice for similar cases")}</span>
                </label>
              ) : !meta.isConnectorExternalSend ? (
                <div className="pp-approval-dock-note-col">
                  <input
                    ref={noteInputRef}
                    type="text"
                    className="pp-decision-note-input pp-approval-dock-note"
                    value={note}
                    disabled={busy}
                    placeholder={tr("可选：补充说明或拒绝理由…", "Optional: add a note or rejection reason…")}
                    onChange={(e) => setNote(e.target.value)}
                  />
                  {meta.canRememberPreference && (
                    <label className="pp-decision-remember-row">
                      <input
                        type="checkbox"
                        checked={rememberPreference}
                        disabled={busy}
                        onChange={(e) => setRememberPreference(e.target.checked)}
                      />
                      <span>{tr("记住我的选择，以后同类情况默认按此处理", "Remember my choice for similar cases")}</span>
                    </label>
                  )}
                </div>
              ) : (
                <span className="pp-approval-dock-spacer" />
              )}

              {!hasChoiceList && (
                <div className="pp-approval-dock-actions">
                  {current.actionKind === "browser_takeover" && (
                    <Button
                      type="button"
                      variant="glass"
                      disabled={busy}
                      title={tr("切到 Keyline 内置浏览器对应页签完成操作", "Switch to the corresponding tab in Keyline's built-in browser")}
                      onClick={() => {
                        const tabId = typeof current.detail?.tabId === "string" ? current.detail.tabId : undefined;
                        window.dispatchEvent(new CustomEvent("keyline:open-browser-tab", {
                          detail: {
                            tabId,
                            rootTaskId: current.rootTaskId,
                            taskId: current.taskId,
                            channelId: current.channelId,
                            agentId: current.agentId,
                          },
                        }));
                      }}
                    >
                      {tr("前往内置浏览器", "Open Built-in Browser")}
                    </Button>
                  )}
                  {orderedOptions.map((opt) => {
                    const isThisOptionBusy = busy && busyOptionId === opt.id;
                    const busyLabel = meta.isConnectorExternalSend && !isRejectApprovalOption(opt)
                      ? tr("发送中…", "Sending…")
                      : tr("提交中…", "Submitting…");
                    return opt.tone === "primary" ? (
                      <button
                        key={opt.id}
                        type="button"
                        className="pp-btn-primary"
                        disabled={busy || (draft.empty && !isRejectApprovalOption(opt))}
                        title={opt.description}
                        onClick={() => { void handleChoose(opt); }}
                      >
                        {isThisOptionBusy
                          ? busyLabel
                          : (opt.id === meta.recommendedOptionId
                            ? tr("推荐 · {label}", "Recommended · {label}", { label: opt.label })
                            : opt.label)}
                      </button>
                    ) : (
                      <Button
                        key={opt.id}
                        variant="glass"
                        disabled={busy || (draft.empty && !isRejectApprovalOption(opt))}
                        data-destructive={opt.tone === "destructive" ? "" : undefined}
                        title={opt.description}
                        onClick={() => { void handleChoose(opt); }}
                      >
                        {isThisOptionBusy ? busyLabel : opt.label}
                      </Button>
                    );
                  })}
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </section>
  );
}
