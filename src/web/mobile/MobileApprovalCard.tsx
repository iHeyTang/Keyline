import { useEffect, useMemo, useState, type RefObject } from "react";
import { isRepositoryMaintenanceApproval, type ApprovalRequest } from "../../../packages/agent/protocol.ts";
import {
  APPROVAL_ACTION_KIND_LABELS,
  CUSTOM_DECISION_OPTION_ID,
  approvalDraftState,
  extractApprovalDetailSummary,
  formatApprovalDisplayTitle,
  formatApprovalTabLabel,
  formatBrowserUploadBytes,
  isCustomDecisionOptionId,
  isRejectApprovalOption,
  orderDecisionChoicesForList,
  pickRemoteApproveOptionId,
  pickRemoteRejectOptionId,
  resolveApprovalOptions,
  shouldHideApprovalSummaryInExplainBlock,
} from "../../shared/approval-presentation.ts";
import { deviceDisplayName } from "../../shared/cloud-presentation.ts";
import { useI18n } from "../../shared/i18n.ts";
import { formatMobileTime, mobileCardSummary, sanitizeExternalHref } from "./mobile-helpers.ts";
import { FileIcon } from "./MobilePrimitives.tsx";
import type { MobileWorkspaceStore } from "./mobile-workspace-store.ts";

export function MobileApprovalCard({
  approval,
  store,
  contextTitle,
  compact = false,
  inSheet = false,
  onOpenMatter,
  onResolved,
}: {
  approval: ApprovalRequest;
  store: MobileWorkspaceStore;
  contextTitle?: string | null;
  compact?: boolean;
  inSheet?: boolean;
  onOpenMatter?: (taskId: string) => void;
  onResolved?: () => void;
}) {
  const { tr } = useI18n();
  const detail = useMemo(() => extractApprovalDetailSummary(approval), [approval]);
  const resolvedOptions = useMemo(() => resolveApprovalOptions(approval), [approval]);
  const nonRejectOptions = useMemo(
    () => resolvedOptions.filter((o) => !isRejectApprovalOption(o)),
    [resolvedOptions],
  );
  // Desktop orders secondary actions before the primary action. A radio list
  // must never turn that order into consent to all future sends or persistent project/global grants.
  const outgoing = detail.isConnectorExternalSend || (approval.actionKind === "external_send"
    && nonRejectOptions.some((opt) => opt.id === "approve_and_auto_send"));
  const hasPersistentGrantOption = nonRejectOptions.some(
    (opt) => opt.id === "accept_project" || opt.id === "accept_session" || opt.id === "accept_always",
  );
  const onceId = outgoing
    ? nonRejectOptions.find((opt) => opt.id === "approve_send")?.id
      ?? nonRejectOptions.find((opt) => opt.id !== "approve_and_auto_send")?.id
    : hasPersistentGrantOption
      ? nonRejectOptions.find((opt) => opt.id === "accept")?.id
      : undefined;
  const showChoiceList = detail.shouldRenderChoiceList || nonRejectOptions.length >= 2 || (outgoing && !onceId);
  const orderedChoices = useMemo(() => {
    if (!showChoiceList) return [];
    const baseSource = detail.supportsCustomDecision && !approval.options?.length ? [] : nonRejectOptions;
    const base = orderDecisionChoicesForList(baseSource, onceId ?? detail.recommendedOptionId);
    if (!outgoing && detail.supportsCustomDecision) {
      return [
        ...base,
        {
          id: CUSTOM_DECISION_OPTION_ID,
          label: tr("其他", "Other"),
          description: tr("按自己的想法填写", "Write your own answer"),
          tone: "default" as const,
        },
      ];
    }
    return base;
  }, [showChoiceList, outgoing, onceId, detail.recommendedOptionId, detail.supportsCustomDecision, approval.options?.length, nonRejectOptions, tr]);

  const [choice, setChoice] = useState<string>();
  const defaultChoice = onceId ?? orderedChoices[0]?.id;
  const selectedOptionId = orderedChoices.find((opt) => opt.id === (choice ?? defaultChoice))?.id;
  const isCustomSelected = isCustomDecisionOptionId(selectedOptionId);
  const approvalOptionId = showChoiceList ? selectedOptionId : pickRemoteApproveOptionId(resolvedOptions);
  const isSecretInput = approval.actionKind === "secret_input";
  const [showNote, setShowNote] = useState(false);
  const [note, setNote] = useState("");
  const [rememberPreference, setRememberPreference] = useState(false);
  const [editingDraft, setEditingDraft] = useState(false);
  const [draftText, setDraftText] = useState(detail.initialDraftText);
  const [submitting, setSubmitting] = useState<"approved" | "rejected" | null>(null);

  useEffect(() => {
    setDraftText(detail.initialDraftText);
    setEditingDraft(false);
    setRememberPreference(false);
    setChoice(undefined);
    setNote("");
    setShowNote(false);
  }, [approval.id, detail.initialDraftText]);

  const draft = approvalDraftState(detail, draftText, note);
  const noteVisible = !isSecretInput && !outgoing && (
    detail.supportsCustomDecision ? isCustomSelected : showNote
  );
  const canApprove = !isSecretInput
    && Boolean(approvalOptionId)
    && !draft.empty
    && (!isCustomSelected || Boolean(note.trim()));

  const title = formatApprovalDisplayTitle(approval, { contextTitle });
  const repositoryMaintenance = isRepositoryMaintenanceApproval(approval);
  const kindLabel = repositoryMaintenance
    ? tr("仓库维护授权", "Repository maintenance approval")
    : (APPROVAL_ACTION_KIND_LABELS[approval.actionKind] ?? approval.actionKind);
  const agentName = store.agentsById.get(approval.agentId)?.name
    ?? (typeof (approval as unknown as Record<string, unknown>).agentName === "string"
      ? String((approval as unknown as Record<string, unknown>).agentName)
      : undefined);
  const remote = approval as ApprovalRequest & { requestDeviceId?: string; sourceDeviceId?: string; requestDeviceName?: string };
  const origin = store.bridge.devices.find((device) => device.deviceId === (remote.requestDeviceId ?? remote.sourceDeviceId));
  const requestDeviceName = origin ? deviceDisplayName(origin)
    : typeof remote.requestDeviceName === "string" ? remote.requestDeviceName : undefined;
  const linkedMatterId = approval.rootTaskId || approval.taskId;

  const interceptionReason = detail.reviewEscalationReason && detail.interceptionReason?.includes(detail.reviewEscalationReason)
    ? undefined
    : detail.interceptionReason;
  const aiReady = detail.aiExplanation?.status === "ready"
    && Boolean(detail.aiExplanation.whatItDoes || detail.aiExplanation.impact || detail.aiExplanation.checkFocus);
  const aiPending = detail.aiExplanation?.status === "pending";
  const rawSummary = approval.summary || detail.instantSummary || detail.reason || "";
  const duplicateEscalationSummary = Boolean(
    detail.reviewEscalationReason && rawSummary.trim() === detail.reviewEscalationReason.trim(),
  );
  const topSummary = !duplicateEscalationSummary
    ? (aiReady && detail.aiExplanation?.whatItDoes
        ? detail.aiExplanation.whatItDoes
        : (!shouldHideApprovalSummaryInExplainBlock(approval, detail, rawSummary) ? rawSummary : detail.instantSummary || rawSummary))
    : "";
  const safeElicitationHref = detail.elicitationUrl ? sanitizeExternalHref(detail.elicitationUrl) : null;
  const safeBrowserHref = detail.browserUrl ? sanitizeExternalHref(detail.browserUrl) : null;

  const handleAction = async (status: "approved" | "rejected") => {
    const useCustom = status === "approved" && isCustomSelected;
    if (submitting || !store.workstationOnline) return;
    if (status === "approved" && !canApprove) return;
    setSubmitting(status);
    try {
      const chosenOptionId = useCustom
        ? CUSTOM_DECISION_OPTION_ID
        : status === "approved"
          ? approvalOptionId
          : pickRemoteRejectOptionId(resolvedOptions);
      const resolvedNote = outgoing
        ? (status === "approved" ? draft.note : undefined)
        : ((useCustom || !detail.supportsCustomDecision) && note.trim() ? note.trim() : undefined);
      await store.resolveApproval({
        approval,
        status,
        ...(chosenOptionId ? { chosenOptionId } : {}),
        ...(resolvedNote ? { note: resolvedNote } : {}),
        ...(!isSecretInput && detail.canRememberPreference && rememberPreference ? { rememberPreference: true } : {}),
      });
      onResolved?.();
    } catch (err) {
      store.showToast(
        err instanceof Error ? err.message : tr("提交审批失败，请稍后重试", "Failed to resolve approval"),
        "error",
      );
    } finally {
      setSubmitting(null);
    }
  };

  return (
    <article className={`m-approval-card${inSheet ? " is-in-sheet" : ""}`}>
      <div className="m-approval-top">
        <div className="m-approval-tags">
          <span className={`m-pill ${isSecretInput ? "is-danger" : "is-warn"}`}>{kindLabel}</span>
          {detail.reversibilityLabel && (
            <span className={`m-pill ${detail.reversibility === "one_way" ? "is-danger" : "is-muted"}`}>
              {detail.reversibilityLabel}
            </span>
          )}
          {detail.riskSignals.slice(0, 3).map((sig) => (
            <span
              key={sig.label}
              className={`m-pill ${
                sig.tone === "danger"
                  ? "is-danger"
                  : sig.tone === "warn"
                    ? "is-warn"
                    : sig.tone === "info"
                      ? "is-info"
                      : "is-muted"
              }`}
            >
              {sig.label}
            </span>
          ))}
        </div>
        <span className="m-cell-time">{formatMobileTime(approval.createdAt)}</span>
      </div>

      <h3 className="m-approval-title">{title}</h3>

      {(agentName || requestDeviceName) && (
        <div className="m-msg-meta" style={{ padding: 0 }}>
          {agentName && <span>@{agentName}</span>}
          {agentName && requestDeviceName && <span>·</span>}
          {requestDeviceName && <span>{requestDeviceName}</span>}
        </div>
      )}

      {detail.reviewEscalationReason && (
        <div className="m-approval-reason-box">
          <span className="m-approval-reason-kicker">{tr("为什么需要你确认", "Why your approval is needed")}</span>
          <p className="m-approval-summary">{detail.reviewEscalationReason}</p>
        </div>
      )}

      {detail.recommendation && !outgoing && (
        <div className="m-approval-rec">
          <span className="m-approval-rec-kicker">{tr("推荐建议", "Recommendation")}</span>
          <span>{detail.recommendation}</span>
        </div>
      )}

      {outgoing ? (
        <div className="m-approval-draft-section">
          <div className="m-approval-draft-head">
            <span className="m-approval-draft-label">{tr("待发送正文", "Message")}</span>
            {detail.isConnectorExternalSend && (
              <button
                type="button"
                className="m-dock-link-btn"
                disabled={!store.workstationOnline || submitting !== null || (editingDraft && draft.empty)}
                aria-label={editingDraft ? tr("完成编辑", "Done editing") : tr("编辑发送正文", "Edit message")}
                onClick={() => setEditingDraft((v) => !v)}
              >
                {editingDraft ? tr("完成", "Done") : tr("编辑", "Edit")}
              </button>
            )}
          </div>
          {editingDraft ? (
            <textarea
              aria-label={tr("即将发送的外部正文", "Outgoing message")}
              aria-invalid={draft.empty || undefined}
              className="m-approval-draft-textarea"
              rows={4}
              value={draftText}
              disabled={!store.workstationOnline || submitting !== null}
              onChange={(e) => setDraftText(e.target.value)}
            />
          ) : (
            <div className="m-approval-summary m-approval-outgoing">
              {draftText.trim() || (!detail.outboundFileNames?.length && approval.summary)}
              {!!detail.outboundFileNames?.length && (
                <ul className="m-approval-files" aria-label={tr("附件", "Attachments")}>
                  {detail.outboundFileNames.map((file, index) => <li key={index}><FileIcon /><span>{file}</span></li>)}
                </ul>
              )}
            </div>
          )}
          {editingDraft && !!detail.outboundFileNames?.length && (
            <ul className="m-approval-files" aria-label={tr("附件", "Attachments")}>
              {detail.outboundFileNames.map((file, index) => <li key={index}><FileIcon /><span>{file}</span></li>)}
            </ul>
          )}
          {draft.empty && (
            <span role="alert" className="m-approval-draft-err">
              {tr("请输入发送正文，或取消发送。", "Enter a message or cancel sending.")}
            </span>
          )}
        </div>
      ) : detail.browserFileUpload?.files.length ? (
        <div className="m-approval-upload-box">
          {detail.browserFileUpload.reapprovalReason && (
            <div className="m-approval-upload-warn" role="status">
              {tr(
                "注意：审批期间{reason}，请核对最新目标与全部文件后再确认。",
                "Notice: {reason} during approval. Verify the updated destination and all files before confirming.",
                { reason: detail.browserFileUpload.reapprovalReason },
              )}
            </div>
          )}
          <div className="m-approval-upload-meta">
            {detail.browserFileUpload.destinationOrigin && (
              <div>
                <strong>{tr("目标网站：", "Destination: ")}</strong>
                <span className="m-approval-upload-path">{detail.browserFileUpload.destinationOrigin}</span>
              </div>
            )}
            {detail.browserFileUpload.destinationUrl
              && detail.browserFileUpload.destinationUrl !== detail.browserFileUpload.destinationOrigin && (
              <div>
                <strong>{tr("当前页面：", "Page URL: ")}</strong>
                <span className="m-approval-upload-path">{detail.browserFileUpload.destinationUrl}</span>
              </div>
            )}
            {detail.browserFileUpload.formActionOrigin
              && detail.browserFileUpload.formActionOrigin !== detail.browserFileUpload.destinationOrigin && (
              <div>
                <strong>{tr("提交目标：", "Form target: ")}</strong>
                <span className="m-approval-upload-path m-approval-upload-cross-origin">{detail.browserFileUpload.formActionOrigin}</span>
              </div>
            )}
          </div>
          <div className="m-approval-upload-head">
            <strong>
              {tr(
                "待上传本地文件（共 {count} 个{total}）",
                "Local files ({count} total{total})",
                {
                  count: detail.browserFileUpload.files.length,
                  total: detail.browserFileUpload.totalBytes !== undefined
                    ? tr("，总计 {size}", ", {size}", { size: formatBrowserUploadBytes(detail.browserFileUpload.totalBytes) })
                    : "",
                },
              )}
            </strong>
          </div>
          <ol className="m-approval-upload-list" aria-label={tr("待上传本地文件清单", "Files to upload")}>
            {detail.browserFileUpload.files.map((file, idx) => (
              <li key={`${idx}:${file.path}`} className="m-approval-upload-item">
                <span className="m-approval-upload-idx">{idx + 1}.</span>
                <div className="m-approval-upload-file-body">
                  <span className="m-approval-upload-path">{file.path}</span>
                  {file.size !== undefined && (
                    <span className="m-approval-upload-size">
                      {formatBrowserUploadBytes(file.size)} ({file.size} B)
                    </span>
                  )}
                </div>
              </li>
            ))}
          </ol>
        </div>
      ) : topSummary && (
        <p className="m-approval-summary">
          {mobileCardSummary(topSummary)}
        </p>
      )}

      {interceptionReason && (
        <div className="m-approval-interception-inline">
          <strong>{tr("拦截原因：", "Why intercepted: ")}</strong>
          <span>{interceptionReason}</span>
        </div>
      )}

      {(() => {
        const hasScriptExplain = !compact && Boolean(aiReady || aiPending || detail.instantSummary);
        const hasCapabilityGrant = approval.actionKind === "capability_grant" && Boolean(detail.capabilityGrant);
        const hasBrowserUploadManifest = Boolean(detail.browserFileUpload?.files.length);
        const hasCommandOrTool = Boolean(detail.command || (!hasBrowserUploadManifest && detail.toolName));
        const hasMetaKv = Boolean(
          detail.cwd
          || detail.paths.length > 0
          || detail.browserUrl
          || (!hasBrowserUploadManifest && detail.networkHost)
          || detail.elicitationUrl,
        );
        const hasAttempted = Boolean(approval.attempted && approval.attempted.length > 0);
        const hasCollapsibleDetails = hasScriptExplain || hasCapabilityGrant || hasCommandOrTool || hasMetaKv || hasAttempted;
        if (!hasCollapsibleDetails) return null;

        const foldTitle = hasCommandOrTool || hasScriptExplain
          ? tr("查看命令与影响解读", "View command & impact details")
          : hasCapabilityGrant
            ? tr("查看权限申请详情", "View permission scope details")
            : tr("查看执行详情", "View execution details");

        return (
          <details className="m-approval-details-fold">
            <summary className="m-approval-details-summary">
              <span className="m-approval-details-label">{foldTitle}</span>
              <span className="m-approval-details-right">
                {aiPending && <span className="m-pill is-muted">{tr("AI 深度解读中…", "AI analyzing…")}</span>}
                {aiReady && <span className="m-pill is-ready">{tr("AI 解读", "AI Summary")}</span>}
                <span className="m-sys-notice-chev" aria-hidden="true">›</span>
              </span>
            </summary>
            <div className="m-approval-details-body">
              {hasScriptExplain && (
                <div className="m-approval-explain">
                  <div className="m-approval-explain-head">
                    <strong>{tr("脚本解读", "Script Summary")}</strong>
                  </div>
                  {aiReady ? (
                    <>
                      {detail.aiExplanation?.whatItDoes && (
                        <div>
                          <strong>{tr("操作说明：", "What it does: ")}</strong>
                          {detail.aiExplanation.whatItDoes}
                        </div>
                      )}
                      {detail.aiExplanation?.impact && (
                        <div>
                          <strong>{tr("潜在影响：", "Impact: ")}</strong>
                          {detail.aiExplanation.impact}
                        </div>
                      )}
                      {detail.aiExplanation?.checkFocus && (
                        <div>
                          <strong>{tr("核对重点：", "Check focus: ")}</strong>
                          {detail.aiExplanation.checkFocus}
                        </div>
                      )}
                    </>
                  ) : detail.instantSummary && (
                    <div>
                      <strong>{tr("做什么：", "What it does: ")}</strong>
                      {detail.instantSummary}
                    </div>
                  )}
                </div>
              )}

              {hasCapabilityGrant && detail.capabilityGrant && (
                <div className="m-approval-meta-kv">
                  <div>
                    <strong>{tr("申请权限：", "Permission: ")}</strong>
                    {detail.capabilityGrant.capabilityLabel}
                    {detail.capabilityGrant.requestedToolTitle ? ` · ${detail.capabilityGrant.requestedToolTitle}` : ""}
                  </div>
                  {detail.capabilityGrant.capabilityDescription && (
                    <div>
                      <strong>{tr("权限范围：", "Scope: ")}</strong>
                      {detail.capabilityGrant.capabilityDescription}
                    </div>
                  )}
                  {detail.capabilityGrant.nextStep && (
                    <div>
                      <strong>{tr("开通后继续：", "Next step: ")}</strong>
                      {detail.capabilityGrant.nextStep}
                    </div>
                  )}
                </div>
              )}

              {detail.command && (
                <pre className="m-approval-code">{detail.command}</pre>
              )}

              {!detail.command && detail.toolName && (
                <div className="m-approval-meta-kv">
                  <div>
                    <strong>{tr("工具：", "Tool: ")}</strong>
                    {detail.toolName}
                  </div>
                  {detail.toolInput && <div>{detail.toolInput.slice(0, 260)}</div>}
                </div>
              )}

              {hasMetaKv && (
                <div className="m-approval-meta-kv">
                  {detail.cwd && <div>{tr("目录：{cwd}", "Dir: {cwd}", { cwd: detail.cwd })}</div>}
                  {detail.paths.length > 0 && (
                    <div>{tr("路径：{paths}", "Paths: {paths}", { paths: detail.paths.slice(0, 3).join("、") })}</div>
                  )}
                  {detail.networkHost && <div>{tr("目标主机：{host}", "Host: {host}", { host: detail.networkHost })}</div>}
                  {detail.elicitationUrl && (
                    <div>
                      {tr("授权链接：", "Auth link: ")}
                      {safeElicitationHref ? (
                        <a href={safeElicitationHref} target="_blank" rel="noopener noreferrer" className="m-approval-ext-link">
                          {detail.elicitationUrl}
                        </a>
                      ) : detail.elicitationUrl}
                    </div>
                  )}
                  {detail.browserUrl && (
                    <div>
                      {tr("页面：", "URL: ")}
                      {safeBrowserHref ? (
                        <a href={safeBrowserHref} target="_blank" rel="noopener noreferrer" className="m-approval-ext-link">
                          {detail.browserUrl}
                        </a>
                      ) : detail.browserUrl}
                    </div>
                  )}
                </div>
              )}

              {hasAttempted && approval.attempted && (
                <div className="m-approval-attempted">
                  <div className="m-approval-attempted-title">
                    {tr(
                      "负责人已尝试 {count} 次排查恢复",
                      approval.attempted.length === 1
                        ? "Owner attempted 1 recovery step"
                        : "Owner attempted {count} recovery steps",
                      { count: approval.attempted.length },
                    )}
                  </div>
                  <ul>
                    {approval.attempted.map((step, idx) => (
                      <li key={idx}>{step}</li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          </details>
        );
      })()}

      {isSecretInput && (
        <div className="m-approval-secret-warn">
          {tr(
            "机密凭据仅允许在发起审批的本机桌面端安全录入，禁止跨设备直接放行。你可以在此拒绝，或回到电脑端完成安全盲填。",
            "Secrets can only be entered securely on the initiating desktop device. You can reject it here or complete it on your computer.",
          )}
        </div>
      )}

      {!isSecretInput && orderedChoices.length > 0 && (
        <div className="m-approval-options" role="radiogroup" aria-label={tr("审批选项", "Decision options")}>
          {orderedChoices.map((opt) => {
            const selected = selectedOptionId === opt.id;
            return (
              <button
                key={opt.id}
                type="button"
                role="radio"
                aria-checked={selected}
                className={`m-approval-option${selected ? " is-selected" : ""}`}
                disabled={submitting !== null || !store.workstationOnline}
                onClick={() => setChoice(opt.id)}
              >
                <span className="m-radio" aria-hidden="true" />
                <div className="m-cell-body">
                  <div className="m-cell-top">
                    <span className="m-cell-title">
                      {opt.label}
                    </span>
                    {!outgoing && opt.recommended && (
                      <span className="m-pill is-ready">{tr("推荐", "Recommended")}</span>
                    )}
                  </div>
                  {opt.description && (
                    <span className="m-cell-sub">
                      {opt.description}
                    </span>
                  )}
                </div>
              </button>
            );
          })}
        </div>
      )}

      {noteVisible && (
        <input
          autoFocus={!detail.supportsCustomDecision || Boolean(approval.options?.length)}
          type="text"
          className="m-approval-note-input"
          placeholder={
            isCustomSelected
              ? tr("输入你的想法或要求…", "Type your thoughts or instructions…")
              : tr("补充审批说明（可选）", "Optional approval note")
          }
          value={note}
          onChange={(e) => setNote(e.target.value)}
          disabled={!store.workstationOnline || submitting !== null}
        />
      )}

      {!isSecretInput && detail.canRememberPreference && (
        <label className="m-approval-remember">
          <input
            type="checkbox"
            checked={rememberPreference}
            disabled={!store.workstationOnline || submitting !== null}
            onChange={(e) => setRememberPreference(e.target.checked)}
          />
          <span>{tr("记住我的选择，以后同类情况默认按此处理", "Remember my choice for similar cases")}</span>
        </label>
      )}

      {((!isSecretInput && !outgoing && !detail.supportsCustomDecision && !noteVisible) || (linkedMatterId && onOpenMatter)) && (
        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          {!isSecretInput && !outgoing && !detail.supportsCustomDecision && !noteVisible && (
            <button
              type="button"
              className="m-text-link-btn"
              disabled={submitting !== null || !store.workstationOnline}
              onClick={() => setShowNote(true)}
            >
              + {tr("添加说明", "Add note")}
            </button>
          )}
          {linkedMatterId && onOpenMatter && (
            <button
              type="button"
              className="m-text-link-btn"
              style={{ marginInlineStart: "auto" }}
              disabled={submitting !== null}
              onClick={() => onOpenMatter(linkedMatterId)}
            >
              {tr("查看关联任务 →", "Open Task →")}
            </button>
          )}
        </div>
      )}

      {!store.workstationOnline && <p className="m-approval-summary">{tr("请等「{name}」上线后再审批。", "Wait for {name} to be online before reviewing.", { name: store.workstationName })}</p>}
      <div className={`m-approval-actions${isSecretInput ? " is-single" : ""}`}>
        <button
          type="button"
          className="m-btn m-btn-danger-soft"
          disabled={!store.workstationOnline || submitting !== null}
          onClick={() => { void handleAction("rejected"); }}
        >
          {submitting === "rejected"
            ? <span className="m-spinner is-sm" />
            : outgoing
              ? tr("取消发送", "Cancel send")
              : detail.supportsCustomDecision
                ? tr("暂不采用", "Decline")
                : tr("拒绝", "Reject")}
        </button>

        {!isSecretInput && (
          <button
            type="button"
            className="m-btn m-btn-primary"
            disabled={!store.workstationOnline || submitting !== null || !canApprove}
            onClick={() => { void handleAction("approved"); }}
          >
            {submitting === "approved"
              ? <span className="m-spinner is-sm" />
              : outgoing
                ? approvalOptionId === "approve_and_auto_send"
                  ? tr("发送并开启自动发送", "Send & enable auto-send")
                  : tr("仅发送这次", "Send once")
                : isCustomSelected
                  ? tr("提交", "Submit")
                  : orderedChoices.length > 0 ? tr("确认选择", "Confirm Choice") : tr("批准执行", "Approve")}
          </button>
        )}
      </div>
    </article>
  );
}

export function MobileApprovalDeck({
  approvals,
  store,
  contextTitle,
  focusedApprovalId,
  approvalTarget,
  deckRef,
  onOpenMatter,
  onResolved,
}: {
  approvals: readonly ApprovalRequest[];
  store: MobileWorkspaceStore;
  contextTitle?: string | null;
  focusedApprovalId?: string;
  approvalTarget?: RefObject<HTMLDivElement | null>;
  deckRef?: RefObject<HTMLDivElement | null>;
  onOpenMatter?: (taskId: string) => void;
  onResolved?: (approvalId: string) => void;
}) {
  const { tr } = useI18n();
  const [activeId, setActiveId] = useState<string>(focusedApprovalId ?? "");

  useEffect(() => {
    if (focusedApprovalId && approvals.some((ap) => ap.id === focusedApprovalId)) {
      setActiveId(focusedApprovalId);
    }
  }, [focusedApprovalId, approvals]);

  const current = useMemo(() => {
    if (approvals.length === 0) return undefined;
    return approvals.find((ap) => ap.id === activeId) ?? approvals[0];
  }, [approvals, activeId]);

  if (!current) return null;

  const currentIndex = approvals.findIndex((ap) => ap.id === current.id);
  const isTargetMatch = Boolean(focusedApprovalId && approvals.some((ap) => ap.id === focusedApprovalId));
  const setDeckNodes = (el: HTMLDivElement | null) => {
    if (deckRef) deckRef.current = el;
    if (isTargetMatch && approvalTarget) approvalTarget.current = el;
  };

  return (
    <div
      className="m-approval-deck"
      data-stream-role="approval"
      ref={setDeckNodes}
      data-approval-target={isTargetMatch || undefined}
    >
      {approvals.length > 1 && (
        <div className="m-approval-deck-bar">
          <div className="m-approval-deck-tabs" role="tablist" aria-label={tr("待处理审批切换", "Pending approvals")}>
            {approvals.map((ap, idx) => {
              const selected = ap.id === current.id;
              const tab = formatApprovalTabLabel(ap, { contextTitle });
              return (
                <button
                  key={ap.id}
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  className={`m-approval-deck-tab${selected ? " is-active" : ""}`}
                  title={tab.tooltip}
                  onClick={() => setActiveId(ap.id)}
                >
                  <span className="m-approval-deck-idx">{idx + 1}</span>
                  <span className="m-approval-deck-label">{tab.tabLabel}</span>
                </button>
              );
            })}
          </div>
          <span className="m-approval-deck-count">
            {currentIndex + 1}/{approvals.length}
          </span>
        </div>
      )}

      <MobileApprovalCard
        key={current.id}
        approval={current}
        store={store}
        contextTitle={contextTitle}
        onOpenMatter={onOpenMatter}
        onResolved={() => onResolved?.(current.id)}
      />
    </div>
  );
}
