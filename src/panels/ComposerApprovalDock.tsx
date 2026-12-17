import { useEffect, useMemo, useRef, useState } from "react";
import { Button } from "../../packages/ui/index.js";
import type {
  AgentProfile,
  ApprovalRequest,
  DecisionOption,
} from "../../packages/agent/protocol.ts";
import {
  APPROVAL_ACTION_KIND_LABELS,
  extractApprovalDetailSummary,
  formatApprovalDisplayTitle,
  formatApprovalTabLabel,
  isRejectApprovalOption,
  orderDecisionChoicesForList,
  resolveApprovalOptions,
  type ApprovalDetailSummary,
  type ApprovalResolveExtra,
} from "../shared/approval-presentation.ts";
import { ApprovalExternalUrlLink, ApprovalRichText } from "./ApprovalRichText";
import { SecretBlindInputForm } from "./SecretBlindInputForm";

export function ApprovalDetailBlock({
  approval,
  meta: providedMeta,
  compact = false,
  onOpenLink,
}: {
  approval: ApprovalRequest;
  meta?: ApprovalDetailSummary;
  compact?: boolean;
  onOpenLink?: (href: string) => void;
}) {
  const meta = useMemo(
    () => providedMeta ?? extractApprovalDetailSummary(approval),
    [approval, providedMeta],
  );
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    setCopied(false);
  }, [approval.id]);

  const hasExplainBlock = Boolean(
    meta.interceptionReason
    || meta.riskSignals.length > 0
    || (meta.aiExplanation && (meta.aiExplanation.status === "pending" || Boolean(meta.aiExplanation.whatItDoes))),
  );

  const hasDetail = Boolean(
    hasExplainBlock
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
    || (approval.actionKind === "capability_grant" && Boolean(meta.capabilityGrant)),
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
      {hasExplainBlock && (
        <div className="pp-approval-explain-box" data-compact={compact || undefined}>
          <div className="pp-approval-explain-head">
            <span className="pp-approval-explain-title">脚本解读</span>
            {aiPending && (
              <span className="pp-approval-explain-status is-pending">AI 深度解读中…</span>
            )}
            {aiReady && (
              <span className="pp-approval-explain-status is-ready">AI 解读</span>
            )}
          </div>

          <div className="pp-approval-explain-rows">
            {aiReady ? (
              <>
                <div className="pp-approval-explain-row">
                  <span className="pp-approval-explain-key">做什么</span>
                  <span className="pp-approval-explain-val">{meta.aiExplanation!.whatItDoes}</span>
                </div>
                {meta.aiExplanation!.impact && (
                  <div className="pp-approval-explain-row">
                    <span className="pp-approval-explain-key">影响风险</span>
                    <span className="pp-approval-explain-val">{meta.aiExplanation!.impact}</span>
                  </div>
                )}
                {meta.aiExplanation!.checkFocus && (
                  <div className="pp-approval-explain-row">
                    <span className="pp-approval-explain-key">核对重点</span>
                    <span className="pp-approval-explain-val">{meta.aiExplanation!.checkFocus}</span>
                  </div>
                )}
              </>
            ) : (
              meta.instantSummary && (
                <div className="pp-approval-explain-row">
                  <span className="pp-approval-explain-key">做什么</span>
                  <span className="pp-approval-explain-val">{meta.instantSummary}</span>
                </div>
              )
            )}
            {meta.interceptionReason && (
              <div className="pp-approval-explain-row is-reason">
                <span className="pp-approval-explain-key">拦截原因</span>
                <span className="pp-approval-explain-val">{meta.interceptionReason}</span>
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
            <span className="pp-approval-detail-label">执行命令</span>
            <button type="button" className="pp-text-link" onClick={handleCopyCommand}>
              {copied ? "已复制" : "复制命令"}
            </button>
          </div>
          <pre className="pp-approval-code-block">{meta.command}</pre>
        </div>
      )}

      {meta.networkHost && (
        <div className="pp-approval-detail-row">
          <span className="pp-approval-detail-label">目标主机</span>
          <span className="pp-mono pp-approval-path">{meta.networkHost}</span>
        </div>
      )}

      {meta.elicitationUrl && (
        <div className="pp-approval-detail-row">
          <span className="pp-approval-detail-label">授权链接</span>
          <ApprovalExternalUrlLink
            url={meta.elicitationUrl}
            className="pp-mono pp-approval-path"
            onOpenLink={onOpenLink}
          />
        </div>
      )}

      {meta.cwd && (
        <div className="pp-approval-detail-row">
          <span className="pp-approval-detail-label">工作目录</span>
          <span className="pp-mono pp-approval-path">{meta.cwd}</span>
        </div>
      )}

      {meta.paths.length > 0 && (
        <div className="pp-approval-detail-row">
          <span className="pp-approval-detail-label">涉及路径</span>
          <div className="pp-approval-path-list">
            {meta.paths.slice(0, maxVisiblePaths).map((p) => (
              <span key={p} className="pp-mono pp-approval-path">{p}</span>
            ))}
            {meta.paths.length > maxVisiblePaths && (
              <span className="pp-mono">…等共 {meta.paths.length} 项</span>
            )}
          </div>
        </div>
      )}

      {approval.actionKind === "cross_channel_history" && meta.requestedPlatform && (
        <div className="pp-approval-detail-row">
          <span className="pp-approval-detail-label">目标渠道</span>
          <span>{meta.requestedPlatform}</span>
        </div>
      )}

      {approval.actionKind === "cross_channel_history" && meta.query && (
        <div className="pp-approval-detail-row">
          <span className="pp-approval-detail-label">检索词</span>
          <span className="pp-mono pp-approval-path">{meta.query}</span>
        </div>
      )}

      {approval.actionKind === "extension_write" && meta.extensionId && (
        <div className="pp-approval-detail-row">
          <span className="pp-approval-detail-label">目标扩展</span>
          <span className="pp-mono pp-approval-path">{meta.extensionId}</span>
        </div>
      )}

      {approval.actionKind === "browser_takeover" && (
        <>
          {meta.browserTitle && (
            <div className="pp-approval-detail-row">
              <span className="pp-approval-detail-label">当前网页</span>
              <span>{meta.browserTitle}</span>
            </div>
          )}
          {meta.browserUrl && (
            <div className="pp-approval-detail-row">
              <span className="pp-approval-detail-label">页面地址</span>
              <ApprovalExternalUrlLink
                url={meta.browserUrl}
                className="pp-mono pp-approval-path"
                onOpenLink={onOpenLink}
              />
            </div>
          )}
          <div className="pp-approval-detail-row">
            <span className="pp-approval-detail-label">快捷接管</span>
            <button type="button" className="pp-text-link" onClick={handleOpenEmbeddedBrowser}>
              在内置浏览器中打开 ↗
            </button>
          </div>
        </>
      )}

      {approval.actionKind === "secret_input" && meta.secretInput && (
        <>
          <div className="pp-approval-detail-row">
            <span className="pp-approval-detail-label">
              {meta.secretInput.targetKind === "ephemeral_secret" ? "使用方式" : "写入目标"}
            </span>
            <span className="pp-mono pp-approval-path">{meta.secretInput.targetSummary}</span>
          </div>
          <div className="pp-approval-detail-row">
            <span className="pp-approval-detail-label">
              {meta.secretInput.targetKind === "ephemeral_secret" ? "输入字段" : "配置字段"}
            </span>
            <span>{meta.secretInput.fields.map((f) => f.label).join("、")}</span>
          </div>
        </>
      )}

      {approval.actionKind === "capability_grant" && meta.capabilityGrant && (
        <>
          <div className="pp-approval-detail-row">
            <span className="pp-approval-detail-label">申请权限</span>
            <span>
              {meta.capabilityGrant.capabilityLabel}
              {meta.capabilityGrant.requestedToolTitle ? ` · ${meta.capabilityGrant.requestedToolTitle}` : ""}
            </span>
          </div>
          {meta.capabilityGrant.capabilityDescription && (
            <div className="pp-approval-detail-row">
              <span className="pp-approval-detail-label">权限范围</span>
              <span>
                <ApprovalRichText text={meta.capabilityGrant.capabilityDescription} onOpenLink={onOpenLink} />
                （可随时在伙伴设置中关闭）
              </span>
            </div>
          )}
          {meta.capabilityGrant.nextStep && (
            <div className="pp-approval-detail-row">
              <span className="pp-approval-detail-label">开通后继续</span>
              <span><ApprovalRichText text={meta.capabilityGrant.nextStep} onOpenLink={onOpenLink} /></span>
            </div>
          )}
        </>
      )}

      {meta.toolName && !meta.command && (
        <div className="pp-approval-detail-row">
          <span className="pp-approval-detail-label">调用工具</span>
          <span className="pp-mono">{meta.toolName}</span>
        </div>
      )}

      {meta.reason && meta.reason !== approval.summary && approval.actionKind !== "browser_takeover" && (
        <div className="pp-approval-detail-row">
          <span className="pp-approval-detail-label">申请说明</span>
          <span><ApprovalRichText text={meta.reason} onOpenLink={onOpenLink} /></span>
        </div>
      )}

      {meta.toolInput && !meta.command && (
        <div className="pp-approval-detail-section">
          <span className="pp-approval-detail-label">工具参数</span>
          <pre className="pp-approval-code-block">{meta.toolInput}</pre>
        </div>
      )}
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
  ) => Promise<void> | void;
  onSecretSubmitted?: () => Promise<void> | void;
  onOpenLink?: (href: string) => void;
  contextTitle?: string | null;
  hideSecretSummary?: boolean;
  showAgentBadge?: boolean;
  className?: string;
}) {
  const [activeId, setActiveId] = useState<string>("");
  const [collapsed, setCollapsed] = useState(false);
  const [note, setNote] = useState("");
  const [rememberPreference, setRememberPreference] = useState(false);
  const [editingDraft, setEditingDraft] = useState(false);
  const [draftText, setDraftText] = useState("");
  const [busyId, setBusyId] = useState<string | null>(null);
  const prevCountRef = useRef(0);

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
    [current],
  );

  useEffect(() => {
    setNote("");
    setRememberPreference(false);
    setEditingDraft(false);
    setDraftText(meta?.initialDraftText ?? "");
  }, [current?.id, meta?.initialDraftText]);

  if (!current || !meta) return null;

  const busy = busyId === current.id;
  const agent = agentsById.get(current.agentId);
  const kindLabel = APPROVAL_ACTION_KIND_LABELS[current.actionKind] ?? "操作审批";
  const displayTitle = formatApprovalDisplayTitle(current, { contextTitle });
  const orderedOptions = resolveApprovalOptions(current);
  const choiceListOptions = meta.shouldRenderChoiceList
    ? orderDecisionChoicesForList(current.options ?? orderedOptions, meta.recommendedOptionId)
    : [];
  const hasChoiceList = meta.shouldRenderChoiceList && choiceListOptions.length > 0;
  const summaryText = meta.isConnectorExternalSend && meta.initialDraftText
    ? meta.initialDraftText
    : current.summary;
  const hideSummaryInExplainBlock = Boolean(
    !meta.isConnectorExternalSend
    && summaryText
    && (meta.interceptionReason || meta.riskSignals.length > 0 || meta.aiExplanation?.status === "ready")
    && (meta.aiExplanation?.status === "ready" || (meta.instantSummary && summaryText.trim() === meta.instantSummary.trim())),
  );

  const handleChoose = async (opt: DecisionOption) => {
    if (busy) return;
    setBusyId(current.id);
    const isReject = isRejectApprovalOption(opt);
    const resolvedNote = meta.isConnectorExternalSend
      ? (editingDraft && draftText.trim() && draftText.trim() !== meta.initialDraftText ? draftText.trim() : undefined)
      : (note.trim() || undefined);
    const extra: ApprovalResolveExtra | undefined = meta.canRememberPreference && rememberPreference
      ? { rememberPreference: true }
      : undefined;
    try {
      await onResolve(
        current.id,
        isReject ? "rejected" : "approved",
        opt.id,
        resolvedNote,
        extra,
      );
      setNote("");
      setRememberPreference(false);
      setEditingDraft(false);
    } finally {
      setBusyId((prev) => (prev === current.id ? null : prev));
    }
  };

  return (
    <section
      className={className ? `pp-composer-approval-dock ${className}` : "pp-composer-approval-dock"}
      data-collapsed={collapsed || undefined}
      aria-label="待处理审批"
    >
      <div className="pp-approval-dock-bar">
        <div className="pp-approval-dock-tabs" role="tablist" aria-label="审批页签">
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

        <div className="pp-approval-dock-controls">
          {approvals.length > 1 && (
            <span className="pp-approval-dock-count pp-mono" aria-label={`第 ${currentIndex + 1} 项，共 ${approvals.length} 项`}>
              {currentIndex + 1}/{approvals.length}
            </span>
          )}
          <button
            type="button"
            className="pp-approval-dock-toggle"
            aria-expanded={!collapsed}
            title={collapsed ? "展开审批详情" : "折叠审批面板"}
            onClick={() => setCollapsed((v) => !v)}
          >
            <span>{collapsed ? "展开" : "收起"}</span>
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
          role="tabpanel"
          data-secret={current.actionKind === "secret_input" ? "true" : undefined}
        >
          <div className="pp-approval-dock-scroll" data-keyline-selectable="">
            <div className="pp-approval-dock-heading">
              <div className="pp-approval-dock-pills">
                <span className="pp-approval-pill is-warn">{kindLabel}</span>
                {meta.questionKindLabel && current.actionKind === "owner_escalation" && (
                  <span className="pp-approval-pill is-accent">{meta.questionKindLabel}</span>
                )}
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
              <div className="pp-approval-dock-title">{displayTitle}</div>
            </div>

            {meta.recommendation && (
              <div className="pp-decision-recommendation">
                <span className="pp-decision-rec-kicker">推荐建议</span>
                <span className="pp-decision-rec-text">
                  <ApprovalRichText text={meta.recommendation} onOpenLink={onOpenLink} />
                </span>
              </div>
            )}

            {meta.isConnectorExternalSend ? (
              <div className="pp-decision-draft-box">
                <div className="pp-approval-detail-label-row">
                  <span className="pp-approval-detail-label">即将发送的外部正文</span>
                  <button
                    type="button"
                    className="pp-text-link"
                    disabled={busy}
                    onClick={() => setEditingDraft((v) => !v)}
                  >
                    {editingDraft ? "完成编辑" : "编辑发送正文"}
                  </button>
                </div>
                {editingDraft ? (
                  <textarea
                    className="keyline-input pp-decision-note-input"
                    rows={3}
                    value={draftText}
                    disabled={busy}
                    onChange={(e) => setDraftText(e.target.value)}
                    style={{ width: "100%", resize: "vertical", fontFamily: "inherit", lineHeight: 1.5 }}
                  />
                ) : (
                  <p className="pp-approval-dock-summary">
                    <ApprovalRichText text={draftText || summaryText || ""} onOpenLink={onOpenLink} />
                  </p>
                )}
              </div>
            ) : (
              summaryText && !hideSummaryInExplainBlock && !(current.actionKind === "secret_input" && meta.secretInput && hideSecretSummary) && (
                <p className="pp-approval-dock-summary">
                  <ApprovalRichText text={summaryText} onOpenLink={onOpenLink} />
                </p>
              )
            )}

            {current.actionKind === "secret_input" && meta.secretInput ? (
              <SecretBlindInputForm
                approval={current}
                secretMeta={meta.secretInput}
                compact
                onSubmitted={onSecretSubmitted}
                onCancel={() => onResolve(current.id, "rejected", "cancel")}
                onOpenLink={onOpenLink}
              />
            ) : (
              <ApprovalDetailBlock approval={current} meta={meta} compact onOpenLink={onOpenLink} />
            )}

            {current.attempted && current.attempted.length > 0 && (
              <details className="pp-decision-attempted">
                <summary>负责人已尝试 {current.attempted.length} 次排查恢复</summary>
                <ul>
                  {current.attempted.map((item, idx) => (
                    <li key={idx}><ApprovalRichText text={item} onOpenLink={onOpenLink} /></li>
                  ))}
                </ul>
              </details>
            )}

            {hasChoiceList && (
              <div className="pp-decision-choice-list" role="group" aria-label="可选方案">
                {choiceListOptions.map((opt) => {
                  const isRec = opt.id === meta.recommendedOptionId;
                  const isReject = isRejectApprovalOption(opt);
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      className="pp-decision-choice-item"
                      data-recommended={isRec ? "true" : undefined}
                      data-destructive={isReject ? "true" : undefined}
                      disabled={busy}
                      onClick={() => { void handleChoose(opt); }}
                    >
                      <span className="pp-decision-choice-head">
                        <span className="pp-decision-choice-label">{busy ? "提交中…" : opt.label}</span>
                        {isRec && <span className="pp-decision-rec-pill">推荐</span>}
                      </span>
                      {opt.description && (
                        <span className="pp-decision-choice-desc">{opt.description}</span>
                      )}
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          {!(current.actionKind === "secret_input" && meta.secretInput) && (
            <div className="pp-approval-dock-footer">
              {!meta.isConnectorExternalSend ? (
                <div className="pp-approval-dock-note-col">
                  <input
                    type="text"
                    className="pp-decision-note-input pp-approval-dock-note"
                    value={note}
                    disabled={busy}
                    placeholder={
                      hasChoiceList
                        ? "可选：补充说明或调整意见（点击上方选项时一并附带）…"
                        : "可选：补充说明或拒绝理由…"
                    }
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
                      <span>记住我的选择，以后同类情况默认按此处理</span>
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
                      title="切到 Keyline 内置浏览器对应页签完成操作"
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
                      前往内置浏览器
                    </Button>
                  )}
                  {orderedOptions.map((opt) => (
                    opt.tone === "primary" ? (
                      <button
                        key={opt.id}
                        type="button"
                        className="pp-btn-primary"
                        disabled={busy}
                        title={opt.description}
                        onClick={() => { void handleChoose(opt); }}
                      >
                        {busy ? "提交中…" : (opt.id === meta.recommendedOptionId ? `推荐 · ${opt.label}` : opt.label)}
                      </button>
                    ) : (
                      <Button
                        key={opt.id}
                        variant="glass"
                        disabled={busy}
                        data-destructive={opt.tone === "destructive" ? "" : undefined}
                        title={opt.description}
                        onClick={() => { void handleChoose(opt); }}
                      >
                        {opt.label}
                      </Button>
                    )
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </section>
  );
}
