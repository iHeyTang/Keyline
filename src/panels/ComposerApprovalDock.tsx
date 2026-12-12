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
  formatApprovalTabLabel,
  isRejectApprovalOption,
  resolveApprovalOptions,
  type ApprovalDetailSummary,
} from "../shared/approval-presentation.ts";

export function ApprovalDetailBlock({
  approval,
  meta: providedMeta,
  compact = false,
}: {
  approval: ApprovalRequest;
  meta?: ApprovalDetailSummary;
  compact?: boolean;
}) {
  const meta = useMemo(
    () => providedMeta ?? extractApprovalDetailSummary(approval),
    [approval, providedMeta],
  );
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    setCopied(false);
  }, [approval.id]);

  const hasDetail = Boolean(
    meta.command
    || meta.cwd
    || meta.paths.length > 0
    || meta.networkHost
    || meta.toolName
    || (meta.reason && meta.reason !== approval.summary)
    || meta.toolInput
    || (approval.actionKind === "cross_channel_history" && (meta.requestedPlatform || meta.query))
    || (approval.actionKind === "extension_write" && meta.extensionId)
    || approval.actionKind === "browser_takeover",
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

  return (
    <div className="pp-approval-detail-box" data-compact={compact || undefined}>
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
              <span className="pp-mono pp-approval-path">{meta.browserUrl}</span>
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

      {meta.toolName && !meta.command && (
        <div className="pp-approval-detail-row">
          <span className="pp-approval-detail-label">调用工具</span>
          <span className="pp-mono">{meta.toolName}</span>
        </div>
      )}

      {meta.reason && meta.reason !== approval.summary && approval.actionKind !== "browser_takeover" && (
        <div className="pp-approval-detail-row">
          <span className="pp-approval-detail-label">申请说明</span>
          <span>{meta.reason}</span>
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
  ) => Promise<void> | void;
  showAgentBadge?: boolean;
  className?: string;
}) {
  const [activeId, setActiveId] = useState<string>("");
  const [collapsed, setCollapsed] = useState(false);
  const [note, setNote] = useState("");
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
    setEditingDraft(false);
    setDraftText(meta?.initialDraftText ?? "");
  }, [current?.id, meta?.initialDraftText]);

  if (!current || !meta) return null;

  const busy = busyId === current.id;
  const agent = agentsById.get(current.agentId);
  const kindLabel = APPROVAL_ACTION_KIND_LABELS[current.actionKind] ?? "操作审批";
  const orderedOptions = resolveApprovalOptions(current);
  const summaryText = meta.isConnectorExternalSend && meta.initialDraftText
    ? meta.initialDraftText
    : current.summary;

  const handleChoose = async (opt: DecisionOption) => {
    if (busy) return;
    setBusyId(current.id);
    const isReject = isRejectApprovalOption(opt);
    const resolvedNote = meta.isConnectorExternalSend
      ? (editingDraft && draftText.trim() && draftText.trim() !== meta.initialDraftText ? draftText.trim() : undefined)
      : (note.trim() || undefined);
    try {
      await onResolve(
        current.id,
        isReject ? "rejected" : "approved",
        opt.id,
        resolvedNote,
      );
      setNote("");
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
            const tab = formatApprovalTabLabel(ap);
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
        <div className="pp-approval-dock-panel" role="tabpanel">
          <div className="pp-approval-dock-scroll">
            <div className="pp-approval-dock-heading">
              <div className="pp-approval-dock-title">{current.title}</div>
              <div className="pp-approval-dock-pills">
                <span className="pp-approval-pill is-warn">{kindLabel}</span>
                {showAgentBadge && agent && (
                  <span className="pp-approval-pill">{agent.name}</span>
                )}
                {meta.engineLabel && (
                  <span className="pp-approval-pill is-mono">{meta.engineLabel}</span>
                )}
              </div>
            </div>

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
                  <p className="pp-approval-dock-summary">{draftText || summaryText}</p>
                )}
              </div>
            ) : (
              summaryText && <p className="pp-approval-dock-summary">{summaryText}</p>
            )}

            <ApprovalDetailBlock approval={current} meta={meta} compact />

            {current.attempted && current.attempted.length > 0 && (
              <details className="pp-decision-attempted">
                <summary>负责人已尝试 {current.attempted.length} 次内部自救</summary>
                <ul>
                  {current.attempted.map((item, idx) => (
                    <li key={idx}>{item}</li>
                  ))}
                </ul>
              </details>
            )}
          </div>

          <div className="pp-approval-dock-footer">
            {!meta.isConnectorExternalSend ? (
              <input
                type="text"
                className="pp-decision-note-input pp-approval-dock-note"
                value={note}
                disabled={busy}
                placeholder="可选：补充说明或拒绝理由…"
                onChange={(e) => setNote(e.target.value)}
              />
            ) : (
              <span className="pp-approval-dock-spacer" />
            )}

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
                    {busy ? "提交中…" : opt.label}
                  </button>
                ) : (
                  <Button
                    key={opt.id}
                    type="button"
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
          </div>
        </div>
      )}
    </section>
  );
}
