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
  const showChoiceList = detail.shouldRenderChoiceList || nonRejectOptions.length >= 2;
  const orderedChoices = useMemo(
    () => (showChoiceList ? orderDecisionChoicesForList(nonRejectOptions, detail.recommendedOptionId) : []),
    [showChoiceList, detail.recommendedOptionId, nonRejectOptions],
  );

  const defaultChoiceId = useMemo(() => {
    if (orderedChoices.length > 0) {
      return detail.recommendedOptionId && orderedChoices.some((o) => o.id === detail.recommendedOptionId)
        ? detail.recommendedOptionId
        : orderedChoices[0]?.id ?? "";
    }
    return pickRemoteApproveOptionId(resolvedOptions) ?? "";
  }, [orderedChoices, detail.recommendedOptionId, resolvedOptions]);

  const [selectedOptionId, setSelectedOptionId] = useState<string>(defaultChoiceId);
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
  const isSecretInput = approval.actionKind === "secret_input";
  const linkedMatterId = approval.rootTaskId || approval.taskId;

  const handleAction = async (status: "approved" | "rejected") => {
    if (submitting || !store.workstationOnline) return;
    setSubmitting(status);
    try {
      const chosenOptionId = status === "approved"
        ? (orderedChoices.length > 0 ? selectedOptionId : pickRemoteApproveOptionId(resolvedOptions))
        : pickRemoteRejectOptionId(resolvedOptions);
      await store.resolveApproval({
        approval,
        status,
        ...(chosenOptionId ? { chosenOptionId } : {}),
        ...(note.trim() ? { note: note.trim() } : {}),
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

      {(approval.summary || detail.instantSummary || detail.reason) && (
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
                onClick={() => setSelectedOptionId(opt.id)}
              >
                <span className="m-radio" aria-hidden="true" />
                <div className="m-cell-body">
                  <div className="m-cell-top">
                    <span className="m-cell-title" style={{ whiteSpace: "normal" }}>
                      {opt.label}
                    </span>
                    {opt.recommended && (
                      <span className="m-pill is-ready">{tr("推荐", "Recommended")}</span>
                    )}
                  </div>
                  {opt.description && (
                    <span className="m-cell-sub" style={{ whiteSpace: "normal" }}>
                      {opt.description}
                    </span>
                  )}
                </div>
              </button>
            );
          })}
        </div>
      )}

      {!isSecretInput && (
        showNote ? (
          <input
            type="text"
            className="m-approval-note-input"
            placeholder={tr("补充审批说明（可选）", "Optional approval note")}
            value={note}
            onChange={(e) => setNote(e.target.value)}
            disabled={!store.workstationOnline || submitting !== null}
          />
        ) : (
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
            <button
              type="button"
              className="m-text-link-btn"
              onClick={() => setShowNote(true)}
            >
              + {tr("添加说明备注", "Add note")}
            </button>
            {linkedMatterId && onOpenMatter && (
              <button
                type="button"
                className="m-text-link-btn"
                onClick={() => onOpenMatter(linkedMatterId)}
              >
                {tr("查看关联任务 →", "Open Task →")}
              </button>
            )}
          </div>
        )
      )}

      {isSecretInput && linkedMatterId && onOpenMatter && (
        <div style={{ display: "flex", justifyContent: "flex-end" }}>
          <button
            type="button"
            className="m-text-link-btn"
            onClick={() => onOpenMatter(linkedMatterId)}
          >
            {tr("查看关联任务 →", "Open Task →")}
          </button>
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
          {submitting === "rejected" ? <span className="m-spinner is-sm" /> : tr("拒绝", "Reject")}
        </button>

        {!isSecretInput && (
          <button
            type="button"
            className="m-btn m-btn-primary"
            disabled={!store.workstationOnline || submitting !== null || (orderedChoices.length > 0 && !selectedOptionId)}
            onClick={() => { void handleAction("approved"); }}
          >
            {submitting === "approved"
              ? <span className="m-spinner is-sm" />
              : orderedChoices.length > 0
                ? tr("确认选择", "Confirm Choice")
                : tr("批准执行", "Approve")}
          </button>
        )}
      </div>
    </article>
  );
}
