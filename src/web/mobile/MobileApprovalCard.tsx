import { useMemo, useState } from "react";
import type { ApprovalRequest } from "../../../packages/agent/protocol.ts";
import {
  APPROVAL_ACTION_KIND_LABELS,
  extractApprovalDetailSummary,
  formatApprovalDisplayTitle,
  isRejectApprovalOption,
  orderDecisionChoicesForList,
  pickRemoteApproveOptionId,
  pickRemoteRejectOptionId,
  resolveApprovalOptions,
} from "../../shared/approval-presentation.ts";
import { useI18n } from "../../shared/i18n.ts";
import { deviceDisplayName } from "../../shared/cloud-presentation.ts";
import { formatMobileTime, mobileCardSummary } from "./mobile-helpers.ts";
import { FileIcon } from "./MobilePrimitives.tsx";
import type { MobileWorkspaceStore } from "./mobile-workspace-store.ts";

export function MobileApprovalCard({
  approval,
  store,
  compact = false,
  inSheet = false,
  onOpenMatter,
  onResolved,
}: {
  approval: ApprovalRequest;
  store: MobileWorkspaceStore;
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
  // must never turn that order into consent to all future sends.
  const outgoing = detail.isConnectorExternalSend || (approval.actionKind === "external_send"
    && nonRejectOptions.some(opt => opt.id === "approve_and_auto_send"));
  const onceId = outgoing
    ? nonRejectOptions.find(opt => opt.id === "approve_send")?.id
      ?? nonRejectOptions.find(opt => opt.id !== "approve_and_auto_send")?.id
    : undefined;
  const showChoiceList = detail.shouldRenderChoiceList || nonRejectOptions.length >= 2
    || (outgoing && !onceId);
  const orderedChoices = useMemo(
    () => showChoiceList ? orderDecisionChoicesForList(nonRejectOptions, outgoing ? onceId : detail.recommendedOptionId) : [],
    [showChoiceList, outgoing, onceId, detail.recommendedOptionId, nonRejectOptions],
  );
  const [choice, setChoice] = useState<string>();
  const defaultChoice = outgoing ? onceId : orderedChoices[0]?.id;
  const selectedOptionId = orderedChoices.find(opt => opt.id === (choice ?? defaultChoice))?.id;
  const approvalOptionId = showChoiceList ? selectedOptionId : pickRemoteApproveOptionId(resolvedOptions);
  const isSecretInput = approval.actionKind === "secret_input";
  const canApprove = !isSecretInput && Boolean(approvalOptionId);
  const [showNote, setShowNote] = useState(false);
  const [note, setNote] = useState("");
  const [submitting, setSubmitting] = useState<"approved" | "rejected" | null>(null);

  const title = formatApprovalDisplayTitle(approval);
  const kindLabel = APPROVAL_ACTION_KIND_LABELS[approval.actionKind] ?? approval.actionKind;
  const agentName = store.agentsById.get(approval.agentId)?.name
    ?? (typeof (approval as unknown as Record<string, unknown>).agentName === "string"
      ? String((approval as unknown as Record<string, unknown>).agentName)
      : undefined);
  const remote = approval as ApprovalRequest & { requestDeviceId?: string; sourceDeviceId?: string; requestDeviceName?: string };
  const origin = store.bridge.devices.find(device => device.deviceId === (remote.requestDeviceId ?? remote.sourceDeviceId));
  const requestDeviceName = origin ? deviceDisplayName(origin)
    : typeof remote.requestDeviceName === "string" ? remote.requestDeviceName : undefined;
  const linkedMatterId = approval.rootTaskId || approval.taskId;

  const handleAction = async (status: "approved" | "rejected") => {
    if (submitting || !store.workstationOnline || (status === "approved" && !canApprove)) return;
    setSubmitting(status);
    try {
      const chosenOptionId = status === "approved"
        ? approvalOptionId
        : pickRemoteRejectOptionId(resolvedOptions);
      await store.resolveApproval({
        approval,
        status,
        ...(chosenOptionId ? { chosenOptionId } : {}),
        ...(!outgoing && note.trim() ? { note: note.trim() } : {}),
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
          {detail.riskSignals.slice(0, 2).map((sig) => (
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

      {outgoing ? (
        <div className="m-approval-summary m-approval-outgoing">
          {detail.initialDraftText || (!detail.outboundFileNames?.length && approval.summary)}
          {!!detail.outboundFileNames?.length && (
            <ul className="m-approval-files" aria-label={tr("附件", "Attachments")}>
              {detail.outboundFileNames.map((file, index) => <li key={index}><FileIcon /><span>{file}</span></li>)}
            </ul>
          )}
        </div>
      ) : (approval.summary || detail.instantSummary || detail.reason) && (
        <p className="m-approval-summary">
          {mobileCardSummary(approval.summary || detail.instantSummary || detail.reason || "")}
        </p>
      )}

      {!compact && detail.aiExplanation?.status === "ready" && (detail.aiExplanation.whatItDoes || detail.aiExplanation.impact) && (
        <div className="m-approval-explain">
          {detail.aiExplanation.whatItDoes && (
            <div>
              <strong>{tr("操作说明：", "What it does: ")}</strong>
              {detail.aiExplanation.whatItDoes}
            </div>
          )}
          {detail.aiExplanation.impact && (
            <div>
              <strong>{tr("潜在影响：", "Impact: ")}</strong>
              {detail.aiExplanation.impact}
            </div>
          )}
          {detail.aiExplanation.checkFocus && (
            <div>
              <strong>{tr("核对重点：", "Check focus: ")}</strong>
              {detail.aiExplanation.checkFocus}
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

      {(detail.cwd || detail.paths.length > 0 || detail.browserUrl || detail.networkHost) && (
        <div className="m-approval-meta-kv">
          {detail.cwd && <div>{tr("目录：{cwd}", "Dir: {cwd}", { cwd: detail.cwd })}</div>}
          {detail.paths.length > 0 && (
            <div>{tr("路径：{paths}", "Paths: {paths}", { paths: detail.paths.slice(0, 3).join("、") })}</div>
          )}
          {detail.networkHost && <div>{tr("目标主机：{host}", "Host: {host}", { host: detail.networkHost })}</div>}
          {detail.browserUrl && <div>{tr("页面：{url}", "URL: {url}", { url: detail.browserUrl })}</div>}
        </div>
      )}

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

      {!isSecretInput && !outgoing && showNote && (
        <input
          autoFocus
          type="text"
          className="m-approval-note-input"
          placeholder={tr("补充审批说明（可选）", "Optional approval note")}
          value={note}
          onChange={(e) => setNote(e.target.value)}
          disabled={!store.workstationOnline || submitting !== null}
        />
      )}
      {((!isSecretInput && !outgoing && !showNote) || (linkedMatterId && onOpenMatter)) && (
        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          {!isSecretInput && !outgoing && !showNote && (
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
          {submitting === "rejected" ? <span className="m-spinner is-sm" /> : outgoing ? tr("取消发送", "Cancel send") : tr("拒绝", "Reject")}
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
                : orderedChoices.length > 0 ? tr("确认选择", "Confirm Choice") : tr("批准执行", "Approve")}
          </button>
        )}
      </div>
    </article>
  );
}
