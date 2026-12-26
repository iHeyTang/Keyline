import { useState } from "react";
import { useI18n } from "../../shared/i18n.ts";
import type { LearningReceiptLike } from "../../shared/matter-review-learning.ts";
import { formatMobileTime } from "./mobile-helpers.ts";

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
  const [busy, setBusy] = useState(false);
  const isAgentScope = receipt.scope.startsWith("agent:");
  const isUndone = Boolean(undone || receipt.undone);
  const scopeLabel = receipt.scopeLabel
    || (isAgentScope ? tr("专精跨项目经验", "Specialist Memory") : tr("全局偏好", "Global Preference"));
  const timeText = formatMobileTime(receipt.createdAt);

  const handleUndo = async () => {
    if (!onUndo || busy || isUndone || !workstationOnline) return;
    setBusy(true);
    try {
      await onUndo(receipt);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className="m-learning-receipt"
      data-scope-kind={isAgentScope ? "agent" : "global"}
      data-undone={isUndone || undefined}
      role="status"
    >
      <div className="m-learning-receipt-main">
        <span className={`m-pill ${isAgentScope ? "is-purple" : "is-accent"}`}>
          {scopeLabel}
        </span>
        <span className="m-learning-receipt-summary">{receipt.summary}</span>
        {timeText && <time className="m-sys-notice-time">{timeText}</time>}
      </div>
      {isUndone ? (
        <span className="m-learning-undone-tag">{tr("已撤销", "Undone")}</span>
      ) : onUndo ? (
        <button
          type="button"
          className="m-dock-link-btn m-learning-undo-btn"
          disabled={!workstationOnline || busy}
          onClick={() => { void handleUndo(); }}
        >
          {busy ? tr("撤销中…", "Undoing…") : tr("撤销", "Undo")}
        </button>
      ) : null}
    </div>
  );
}
