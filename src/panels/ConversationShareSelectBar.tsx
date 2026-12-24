import type { ReactNode } from "react";
import { Button } from "../../packages/ui/index.js";
import { useI18n } from "../shared/i18n";
import "./conversation-share-select.css";

export interface ConversationShareSelectBarProps {
  selectedCount: number;
  totalCount: number;
  hasLatestPreset?: boolean;
  onSelectAll: () => void;
  onSelectLatest?: () => void;
  onClear: () => void;
  onCancel: () => void;
  onConfirm: () => void;
}

/**
 * Floating bottom selection bar shown in place of the composer when picking
 * messages directly in the conversation stream to share.
 */
export function ConversationShareSelectBar({
  selectedCount,
  totalCount,
  hasLatestPreset = false,
  onSelectAll,
  onSelectLatest,
  onClear,
  onCancel,
  onConfirm,
}: ConversationShareSelectBarProps) {
  const { tr } = useI18n();
  const allSelected = totalCount > 0 && selectedCount >= totalCount;

  return (
    <div
      className="kl-share-sel-bar"
      role="region"
      aria-label={tr("选择要分享的对话内容", "Select messages to share")}
    >
      <div className="kl-share-sel-bar-left">
        <span className="kl-share-sel-count" data-empty={selectedCount === 0 || undefined}>
          <span className="kl-share-sel-count-dot" aria-hidden="true">
            {selectedCount > 0 ? (
              <svg width="10" height="10" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round">
                <path d="M2.2 6.3 4.8 8.9 9.8 3.4" />
              </svg>
            ) : null}
          </span>
          {selectedCount > 0
            ? tr("已选 {n} 条对话", "{n} selected", { n: selectedCount })
            : tr("点选上方要分享的对话", "Tap messages above to select")}
        </span>

        {totalCount > 0 && (
          <div className="kl-share-sel-quick-actions">
            <button
              type="button"
              className="kl-share-sel-quick-btn"
              onClick={allSelected ? onClear : onSelectAll}
            >
              {allSelected ? tr("取消全选", "Deselect all") : tr("全选", "Select all")}
            </button>
            {hasLatestPreset && onSelectLatest && (
              <button
                type="button"
                className="kl-share-sel-quick-btn"
                onClick={onSelectLatest}
              >
                {tr("仅最新一轮", "Latest turn")}
              </button>
            )}
          </div>
        )}
      </div>

      <div className="kl-share-sel-bar-right">
        <Button variant="text" size="small" onClick={onCancel}>
          {tr("取消", "Cancel")}
        </Button>
        <Button
          variant="filled"
          size="small"
          className="kl-share-accent-btn"
          disabled={selectedCount === 0}
          onClick={onConfirm}
        >
          {selectedCount > 0
            ? tr("下一步 ({n})", "Next ({n})", { n: selectedCount })
            : tr("下一步", "Next")}
        </Button>
      </div>
    </div>
  );
}

export interface SelectableMessageFrameProps {
  active: boolean;
  selected: boolean;
  onToggle: () => void;
  /** Hides the check circle while keeping matching left gutter alignment (e.g. autonomous timeline continuations). */
  hideCheck?: boolean;
  /** Position within a multi-row autonomous work chain so continuous vertical rails stay unbroken. */
  groupPart?: "head" | "middle" | "tail";
  children: ReactNode;
}

/**
 * Wraps a message in the conversation stream when in-stream share selection
 * mode is active. Renders children transparently with zero extra DOM when inactive.
 */
export function SelectableMessageFrame({
  active,
  selected,
  onToggle,
  hideCheck = false,
  groupPart,
  children,
}: SelectableMessageFrameProps) {
  const { tr } = useI18n();
  if (!active) return <>{children}</>;

  return (
    <div
      className="kl-share-sel-row"
      data-selected={selected || undefined}
      data-group-part={groupPart}
      role={hideCheck ? undefined : "checkbox"}
      aria-checked={hideCheck ? undefined : selected}
      aria-label={hideCheck ? undefined : (selected ? tr("已选择此条对话", "Message selected") : tr("选择此条对话", "Select message"))}
      tabIndex={hideCheck ? -1 : 0}
      onClickCapture={(e) => {
        e.preventDefault();
        e.stopPropagation();
        onToggle();
      }}
      onKeyDown={(e) => {
        if (e.key === " " || e.key === "Enter") {
          e.preventDefault();
          e.stopPropagation();
          onToggle();
        }
      }}
    >
      {hideCheck ? (
        <span className="kl-share-sel-spacer" aria-hidden="true" />
      ) : (
        <span className="kl-share-sel-check" aria-hidden="true">
          {selected && (
            <svg width="10.5" height="10.5" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="2.15" strokeLinecap="round" strokeLinejoin="round">
              <path d="M2.2 6.3 4.8 8.9 9.8 3.4" />
            </svg>
          )}
        </span>
      )}
      <div className="kl-share-sel-body">
        {children}
      </div>
    </div>
  );
}
