import { useState, useSyncExternalStore } from "react";
import { Button } from "../../packages/ui/index.js";
import { useI18n } from "../shared/i18n";
import {
  formatReviewAnnotationsPrompt,
  reviewQueueStore,
  type ReviewAnnotationItem,
} from "../shared/review-queue";
import "./review-queue.css";

function getReviewKindLabel(
  kind: ReviewAnnotationItem["targetKind"],
  tr: (zh: string, en: string) => string,
): string {
  switch (kind) {
    case "code_diff":
      return tr("改动", "Diff");
    case "document":
      return tr("文档", "Document");
    case "wiki":
      return tr("项目 Wiki", "Project Wiki");
    case "web_element":
      return tr("网页元素", "Web Element");
  }
}

export function ReviewQueueDock({
  disabled = false,
  onInsertPrompt,
  onSendPrompt,
}: {
  disabled?: boolean;
  onInsertPrompt: (formattedPrompt: string) => void;
  onSendPrompt?: (formattedPrompt: string) => Promise<void> | void;
}) {
  const { tr } = useI18n();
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
    <div className="kl-review-dock" aria-label={tr("待发送定点修订批注", "Pending revision annotations")}>
      <div className="kl-review-dock-head">
        <button
          type="button"
          className="kl-review-dock-toggle"
          aria-expanded={!collapsed}
          onClick={() => setCollapsed((v) => !v)}
        >
          <span className="kl-review-dock-chev" data-open={!collapsed || undefined} aria-hidden="true">›</span>
          <span className="kl-review-dock-title">{tr("待修订批注", "Revision annotations")}</span>
          <span className="kl-review-dock-count">{items.length}</span>
        </button>
        <div className="kl-review-dock-actions">
          <button
            type="button"
            className="kl-review-dock-link"
            disabled={disabled || sending}
            onClick={() => reviewQueueStore.clear()}
          >
            {tr("清空", "Clear")}
          </button>
          <Button
            variant="capsule"
            size="small"
            disabled={disabled || sending}
            onClick={handleInsert}
          >
            {tr("填入输入框", "Insert into input")}
          </Button>
          {onSendPrompt && (
            <Button
              variant="filled"
              size="small"
              disabled={disabled || sending}
              onClick={() => { void handleSendNow(); }}
            >
              {sending ? tr("发送中…", "Sending…") : tr("发给伙伴修改", "Send to Partner")}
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
                    {getReviewKindLabel(item.targetKind, tr)}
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
                    aria-label={tr("移除该批注", "Remove annotation")}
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
                    title={tr("点击修改批注内容", "Click to edit annotation")}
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
