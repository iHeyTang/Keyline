import { useEffect, useMemo, useState } from "react";
import { Button, Modal } from "../../packages/ui/index.js";
import type {
  AgentProfile,
  ApprovalActionKind,
  ApprovalRequest,
  DecisionOption,
} from "../../packages/agent/protocol.ts";

const ACTION_KIND_LABELS: Record<ApprovalActionKind, string> = {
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
};

export interface ApprovalDetailSummary {
  engineLabel?: string;
  command?: string;
  cwd?: string;
  paths: string[];
  networkHost?: string;
  toolName?: string;
  toolInput?: string;
  reason?: string;
  isConnectorExternalSend: boolean;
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
  const toolName = str("toolName");
  const toolInput = str("toolInput");
  const reason = str("reason");
  const isConnectorExternalSend = approval.actionKind === "external_send"
    && Boolean(str("endpointId"))
    && Boolean(str("externalChatId"));

  return {
    ...(engineLabel ? { engineLabel } : {}),
    ...(command ? { command } : {}),
    ...(cwd ? { cwd } : {}),
    paths,
    ...(networkHost ? { networkHost } : {}),
    ...(toolName ? { toolName } : {}),
    ...(toolInput ? { toolInput } : {}),
    ...(reason ? { reason } : {}),
    isConnectorExternalSend,
  };
}

export function isLivePopupApproval(approval: ApprovalRequest): boolean {
  if (approval.status !== "pending") return false;
  const d = (approval.detail && typeof approval.detail === "object" ? approval.detail : {}) as Record<string, unknown>;
  if (d.source === "runtime_permission") return true;
  if (approval.runId) return true;
  return (
    approval.actionKind === "destructive_command"
    || approval.actionKind === "outside_cwd_write"
    || approval.actionKind === "system_change"
    || approval.actionKind === "extension_write"
    || approval.actionKind === "cross_channel_history"
    || approval.actionKind === "budget_override"
  );
}

export function ApprovalPopupModal({
  approvals,
  agentsById,
  open,
  onResolve,
  onDefer,
  onOpenMatter,
}: {
  approvals: ApprovalRequest[];
  agentsById: Map<string, AgentProfile>;
  open: boolean;
  onResolve: (
    approvalId: string,
    status: "approved" | "rejected",
    chosenOptionId?: string,
    note?: string,
  ) => Promise<void> | void;
  onDefer: (approvalId: string) => void;
  onOpenMatter?: (rootTaskId: string) => void;
}) {
  const [index, setIndex] = useState(0);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);

  const safeIndex = approvals.length > 0 ? Math.min(index, approvals.length - 1) : 0;
  const current = open ? approvals[safeIndex] : undefined;

  useEffect(() => {
    setNote("");
    setCopied(false);
    setBusy(false);
  }, [current?.id]);

  useEffect(() => {
    if (index >= approvals.length && approvals.length > 0) {
      setIndex(0);
    }
  }, [approvals.length, index]);

  const meta = useMemo(
    () => (current ? extractApprovalDetailSummary(current) : undefined),
    [current],
  );

  if (!open || !current || !meta) return null;

  const agent = agentsById.get(current.agentId);
  const kindLabel = ACTION_KIND_LABELS[current.actionKind] ?? "操作审批";
  const baseOptions: DecisionOption[] = current.options?.length
    ? current.options
    : [
        { id: "accept", label: "允许本次", tone: "primary" },
        { id: "decline", label: "拒绝", tone: "destructive" },
      ];
  const options: DecisionOption[] = meta.isConnectorExternalSend && !baseOptions.some((o) => o.id === "approve_and_auto_send")
    ? [
        ...baseOptions.filter((o) => o.tone !== "destructive" && o.id !== "reject" && o.id !== "decline"),
        {
          id: "approve_and_auto_send",
          label: "批准并以后自动发送",
          description: "发送本次回复，并将该连接改为自动发送",
          tone: "default",
        },
        ...baseOptions.filter((o) => o.tone === "destructive" || o.id === "reject" || o.id === "decline"),
      ]
    : baseOptions;

  // Put destructive options on the left and primary confirm on the far right (macOS dialog convention).
  const orderedOptions = [
    ...options.filter((o) => o.tone === "destructive" || o.id === "reject" || o.id === "decline" || o.id === "cancel"),
    ...options.filter((o) => o.tone !== "destructive" && o.tone !== "primary" && o.id !== "reject" && o.id !== "decline" && o.id !== "cancel"),
    ...options.filter((o) => o.tone === "primary"),
  ];

  const handleChoose = async (opt: DecisionOption) => {
    if (busy) return;
    setBusy(true);
    const isReject = opt.id === "cancel" || opt.id === "reject" || opt.id === "decline" || opt.tone === "destructive";
    try {
      await onResolve(
        current.id,
        isReject ? "rejected" : "approved",
        opt.id,
        note.trim() || undefined,
      );
      setNote("");
    } finally {
      setBusy(false);
    }
  };

  const handleCopyCommand = () => {
    if (!meta.command || !navigator.clipboard) return;
    void navigator.clipboard.writeText(meta.command).then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    }).catch(() => {});
  };

  return (
    <Modal
      open
      size="regular"
      className="pp-approval-modal"
      title={current.title}
      description={
        <div className="pp-approval-modal-badges">
          <span className="pp-approval-pill is-warn">{kindLabel}</span>
          {agent && <span className="pp-approval-pill">{agent.name}</span>}
          {meta.engineLabel && <span className="pp-approval-pill is-mono">{meta.engineLabel}</span>}
          {approvals.length > 1 && (
            <span className="pp-approval-queue-nav">
              <button
                type="button"
                className="pp-text-link"
                disabled={safeIndex <= 0}
                onClick={() => setIndex((i) => Math.max(0, i - 1))}
              >
                ‹
              </button>
              <span className="pp-mono">{safeIndex + 1} / {approvals.length}</span>
              <button
                type="button"
                className="pp-text-link"
                disabled={safeIndex >= approvals.length - 1}
                onClick={() => setIndex((i) => Math.min(approvals.length - 1, i + 1))}
              >
                ›
              </button>
            </span>
          )}
        </div>
      }
      onCancel={() => {
        if (!busy) onDefer(current.id);
      }}
      actions={
        <div className="pp-approval-modal-footer">
          <div className="pp-approval-modal-footer-left">
            <Button
              type="button"
              variant="glass"
              disabled={busy}
              onClick={() => onDefer(current.id)}
            >
              暂缓处理
            </Button>
            {current.rootTaskId && onOpenMatter && (
              <button
                type="button"
                className="pp-text-link"
                disabled={busy}
                onClick={() => {
                  onDefer(current.id);
                  onOpenMatter(current.rootTaskId!);
                }}
              >
                查看关联任务 →
              </button>
            )}
          </div>
          <div className="pp-approval-modal-footer-right">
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
      }
    >
      <div className="pp-approval-modal-body">
        {current.summary && (
          <p className="pp-approval-modal-summary">{current.summary}</p>
        )}

        {(meta.command || meta.cwd || meta.paths.length > 0 || meta.networkHost || meta.toolName || meta.reason || meta.toolInput) && (
          <div className="pp-approval-detail-box">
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
                <span className="pp-mono">{meta.networkHost}</span>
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
                  {meta.paths.slice(0, 6).map((p) => (
                    <span key={p} className="pp-mono pp-approval-path">{p}</span>
                  ))}
                  {meta.paths.length > 6 && (
                    <span className="pp-mono">…等共 {meta.paths.length} 项</span>
                  )}
                </div>
              </div>
            )}

            {meta.toolName && !meta.command && (
              <div className="pp-approval-detail-row">
                <span className="pp-approval-detail-label">调用工具</span>
                <span className="pp-mono">{meta.toolName}</span>
              </div>
            )}

            {meta.reason && meta.reason !== current.summary && (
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
        )}

        <input
          type="text"
          className="pp-decision-note-input"
          value={note}
          disabled={busy}
          placeholder="可选：补充说明或拒绝理由（会反馈给伙伴）…"
          onChange={(e) => setNote(e.target.value)}
        />
      </div>
    </Modal>
  );
}
