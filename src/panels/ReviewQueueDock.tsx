import { useState, useSyncExternalStore } from "react";
import { Button } from "../../packages/ui/index.js";
import {
  formatReviewAnnotationsPrompt,
  REVIEW_KIND_LABELS,
  reviewQueueStore,
  type ReviewAnnotationItem,
} from "../shared/review-queue";
import "./review-queue.css";

export function ReviewQueueDock({
  disabled = false,
  onInsertPrompt,
  onSendPrompt,
}: {
  disabled?: boolean;
  onInsertPrompt: (formattedPrompt: string) => void;
  onSendPrompt?: (formattedPrompt: string) => Promise<void> | void;
}) {
  const items = useSyncExternalStore(
    reviewQueueStore.subscribe,
    reviewQueueStore.getSnapshot,
    reviewQueueStore.getSnapshot,
  );
  const [collapsed, setCollapsed] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingText, setEditingText] = useState("");
  const [sending, setSending] = useState(false);

  if (items.length === 0) return null;

  const handleInsert = () => {
    const prompt = formatReviewAnnotationsPrompt(items);
    if (!prompt) return;
    onInsertPrompt(prompt);
    reviewQueueStore.clear();
  };

  const handleSendNow = async () => {
    if (disabled || sending) return;
    const prompt = formatReviewAnnotationsPrompt(items);
    if (!prompt) return;
    if (!onSendPrompt) {
      onInsertPrompt(prompt);
      reviewQueueStore.clear();
      return;
    }
    setSending(true);
    try {
      await onSendPrompt(prompt);
      reviewQueueStore.clear();
    } finally {
      setSending(false);
    }
  };

  const startEdit = (item: ReviewAnnotationItem) => {
    setEditingId(item.id);
    setEditingText(item.comment);
  };

  const commitEdit = () => {
    if (editingId && editingText.trim()) {
      reviewQueueStore.updateComment(editingId, editingText);
    }
    setEditingId(null);
    setEditingText("");
  };

  return (
    <div className="kl-review-dock" aria-label="待发送定点修订批注">
      <div className="kl-review-dock-head">
        <button
          type="button"
          className="kl-review-dock-toggle"
          aria-expanded={!collapsed}
          onClick={() => setCollapsed((v) => !v)}
        >
          <span className="kl-review-dock-chev" data-open={!collapsed || undefined} aria-hidden="true">›</span>
          <span className="kl-review-dock-title">待修订批注</span>
          <span className="kl-review-dock-count">{items.length}</span>
        </button>
        <div className="kl-review-dock-actions">
          <button
            type="button"
            className="kl-review-dock-link"
            disabled={disabled || sending}
            onClick={() => reviewQueueStore.clear()}
          >
            清空
          </button>
          <Button
            variant="capsule"
            size="small"
            disabled={disabled || sending}
            onClick={handleInsert}
          >
            填入输入框
          </Button>
          {onSendPrompt && (
            <Button
              variant="filled"
              size="small"
              disabled={disabled || sending}
              onClick={() => { void handleSendNow(); }}
            >
              {sending ? "发送中…" : "发给伙伴修改"}
            </Button>
          )}
        </div>
      </div>

      {!collapsed && (
        <div className="kl-review-dock-list">
          {items.map((item) => {
            const isEditing = editingId === item.id;
            return (
              <div key={item.id} className="kl-review-item" data-kind={item.targetKind}>
                <div className="kl-review-item-top">
                  <span className="kl-review-kind-pill" data-kind={item.targetKind}>
                    {REVIEW_KIND_LABELS[item.targetKind]}
                  </span>
                  <span className="kl-review-item-title" title={item.title}>
                    {item.title}
                  </span>
                  {item.subtitle && (
                    <span className="kl-review-item-sub" title={item.subtitle}>
                      {item.subtitle}
                    </span>
                  )}
                  <button
                    type="button"
                    className="kl-review-item-remove"
                    aria-label="移除该批注"
                    disabled={sending}
                    onClick={() => reviewQueueStore.remove(item.id)}
                  >
                    ×
                  </button>
                </div>
                {item.excerpt && (
                  <div className="kl-review-item-excerpt" title={item.excerpt}>
                    “{item.excerpt}”
                  </div>
                )}
                {isEditing ? (
                  <div className="kl-review-item-edit">
                    <input
                      type="text"
                      className="kl-review-inline-input"
                      value={editingText}
                      autoFocus
                      onChange={(e) => setEditingText(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          e.preventDefault();
                          commitEdit();
                        } else if (e.key === "Escape") {
                          e.preventDefault();
                          setEditingId(null);
                        }
                      }}
                      onBlur={commitEdit}
                    />
                  </div>
                ) : (
                  <button
                    type="button"
                    className="kl-review-item-comment"
                    title="点击修改批注内容"
                    onClick={() => startEdit(item)}
                  >
                    {item.comment}
                  </button>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
