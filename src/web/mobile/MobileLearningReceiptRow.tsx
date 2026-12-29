import { useState } from "react";
import { useI18n } from "../../shared/i18n.ts";
import type { LearningReceiptLike } from "../../shared/matter-review-learning.ts";
import { formatMobileTime } from "./mobile-helpers.ts";
import { MobileBottomSheet } from "./MobilePrimitives.tsx";

export function MobileLearningReceiptRow({
  receipt,
  workstationOnline,
  undone,
  onUndo,
}: {
  receipt: LearningReceiptLike;
  workstationOnline: boolean;
  undone?: boolean;
  onUndo?: (receipt: LearningReceiptLike) => Promise<void> | void;
}) {
  const { tr } = useI18n();
  const [sheetOpen, setSheetOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [justUndid, setJustUndid] = useState(false);

  // Already-undone receipts stay cleanly hidden after reload (matching Desktop),
  // while keeping brief session feedback right after undoing in the active session.
  if (receipt.undone === true && !justUndid) {
    return null;
  }

  const isAgentScope = receipt.scope.startsWith("agent:");
  const isUndone = Boolean(undone || justUndid || receipt.undone);
  const scopeLabel = receipt.scopeLabel
    || (isAgentScope ? tr("伙伴跨空间经验", "Partner Memory") : tr("全局偏好", "Global Preference"));
  const timeText = formatMobileTime(receipt.createdAt);

  const handleUndo = async () => {
    if (!onUndo || busy || isUndone || !workstationOnline) return;
    setBusy(true);
    try {
      await onUndo(receipt);
      setJustUndid(true);
      setSheetOpen(false);
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <button
        type="button"
        className="m-learning-receipt"
        data-scope-kind={isAgentScope ? "agent" : "global"}
        aria-haspopup="dialog"
        aria-expanded={sheetOpen}
        data-undone={isUndone || undefined}
        data-stream-role="receipt"
        onClick={() => setSheetOpen(true)}
      >
        <span className="m-micro-strip-icon" data-tone={isAgentScope ? "purple" : "accent"} aria-hidden="true">✦</span>
        <span className="m-learning-receipt-scope">{scopeLabel}</span>
        <span className="m-micro-strip-sep" aria-hidden="true">·</span>
        <span className="m-learning-receipt-summary">{receipt.summary}</span>
        {isUndone ? (
          <span className="m-learning-undone-tag">{tr("已撤销", "Undone")}</span>
        ) : (
          <span className="m-sys-notice-chev" aria-hidden="true">›</span>
        )}
      </button>

      <MobileBottomSheet
        open={sheetOpen}
        title={tr("本次沉淀的经验", "Learned Memory")}
        subtitle={timeText ? `${scopeLabel} · ${timeText}` : scopeLabel}
        onClose={() => setSheetOpen(false)}
        footer={
          isUndone ? (
            <div className="m-learning-sheet-undone">
              <span className="m-pill is-muted">{tr("已撤销该条经验", "This learned memory was undone")}</span>
            </div>
          ) : onUndo ? (
            <button
              type="button"
              className="m-btn m-btn-danger-soft m-btn-block m-learning-undo-btn"
              disabled={!workstationOnline || busy}
              onClick={() => { void handleUndo(); }}
            >
              {busy
                ? tr("撤销中…", "Undoing…")
                : receipt.previousValue
                  ? tr("撤销并恢复原有记忆", "Undo & Restore Previous Memory")
                  : tr("撤销这条自动沉淀的经验", "Undo Learned Memory")}
            </button>
          ) : undefined
        }
      >
        <div className="m-learning-detail-card">
          <div className="m-learning-detail-row">
            <span className="m-learning-detail-label">{tr("记忆作用域", "Scope")}</span>
            <span className={`m-pill ${isAgentScope ? "is-purple" : "is-accent"}`}>{scopeLabel}</span>
          </div>
          <div className="m-learning-detail-row">
            <span className="m-learning-detail-label">{tr("记忆条目", "Key")}</span>
            <strong className="m-learning-detail-value">{receipt.key}</strong>
          </div>
          <div className="m-learning-detail-block">
            <span className="m-learning-detail-label">{tr("沉淀内容", "Summary")}</span>
            <p className="m-learning-detail-text">{receipt.summary}</p>
          </div>
          {receipt.previousValue && (
            <div className="m-learning-detail-block is-prev">
              <span className="m-learning-detail-label">{tr("替换前的原有记忆", "Previous Memory")}</span>
              <p className="m-learning-detail-text">{receipt.previousValue}</p>
            </div>
          )}
          {timeText && (
            <div className="m-learning-detail-row">
              <span className="m-learning-detail-label">{tr("沉淀时间", "Recorded")}</span>
              <span className="m-learning-detail-meta">{timeText}</span>
            </div>
          )}
        </div>
      </MobileBottomSheet>
    </>
  );
}
