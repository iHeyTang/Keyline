import { memo, useEffect, useState } from "react";
import type { AgentProfile } from "../../packages/agent/protocol.ts";
import { Tooltip } from "../../packages/ui/index.js";
import type { MatterQueuedFollowupItem } from "../shared/matter-queue-dock";
import { useI18n } from "../shared/i18n";
import {
  FileTypeIcon,
  useArtifactMediaSource,
  type AgentArtifactFile,
} from "./AgentArtifactPreview";
import { detectArtifactPreviewKind } from "./artifact-preview-model";

export interface ComposerQueueTrayProps {
  items: readonly MatterQueuedFollowupItem[];
  agentsById?: ReadonlyMap<string, AgentProfile>;
  busyTaskId?: string | null;
  className?: string;
  onPrioritize?: (taskId: string) => Promise<void> | void;
  onCancel?: (taskId: string) => Promise<void> | void;
  onEditItem?: (item: MatterQueuedFollowupItem) => Promise<void> | void;
  onOpenPreview?: (artifact: AgentArtifactFile) => void;
}

function QueueClockGlyph() {
  return (
    <svg
      className="pp-queue-clock-glyph"
      width="12"
      height="12"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.65"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <circle cx="8" cy="8" r="5.6" />
      <path d="M8 5v3.1l2.1 1.2" />
    </svg>
  );
}

function QueueAttachmentChip({
  artifact,
  onOpenPreview,
}: {
  artifact: AgentArtifactFile;
  onOpenPreview?: (artifact: AgentArtifactFile) => void;
}) {
  const { tr } = useI18n();
  const kind = detectArtifactPreviewKind(artifact);
  const isImage = kind === "image";
  const { url, stage, handleMediaError } = useArtifactMediaSource(artifact, isImage);

  if (isImage && url && stage !== "failed") {
    return (
      <button
        type="button"
        className="pp-queue-att-thumb"
        title={tr("预览图片 {name}", "Preview image {name}", { name: artifact.name })}
        aria-label={tr("预览图片 {name}", "Preview image {name}", { name: artifact.name })}
        onClick={(event) => {
          event.stopPropagation();
          onOpenPreview?.(artifact);
        }}
      >
        <img
          src={url}
          alt={artifact.name}
          loading="lazy"
          onError={handleMediaError}
        />
      </button>
    );
  }

  return (
    <button
      type="button"
      className="pp-queue-att-chip"
      title={tr("预览附件 {name}", "Preview attachment {name}", { name: artifact.name })}
      aria-label={tr("预览附件 {name}", "Preview attachment {name}", { name: artifact.name })}
      onClick={(event) => {
        event.stopPropagation();
        onOpenPreview?.(artifact);
      }}
    >
      <span className="pp-queue-att-chip-icon" aria-hidden="true">
        <FileTypeIcon kind={kind} />
      </span>
      <span className="pp-queue-att-chip-name">{artifact.name}</span>
    </button>
  );
}

export const ComposerQueueTray = memo(function ComposerQueueTray({
  items,
  agentsById,
  busyTaskId,
  className,
  onPrioritize,
  onCancel,
  onEditItem,
  onOpenPreview,
}: ComposerQueueTrayProps) {
  const { tr } = useI18n();
  const [collapsed, setCollapsed] = useState(false);
  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>({});

  useEffect(() => {
    if (items.length <= 1 && collapsed) {
      setCollapsed(false);
    }
  }, [items.length, collapsed]);

  useEffect(() => {
    setExpandedIds((prev) => {
      const activeIds = new Set(items.map((item) => item.taskId));
      let changed = false;
      const next: Record<string, boolean> = {};
      for (const [id, open] of Object.entries(prev)) {
        if (open && activeIds.has(id)) {
          next[id] = true;
        } else {
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [items]);

  if (items.length === 0) return null;

  const isMulti = items.length > 1;
  const hasExpandedItem = items.some((item) => Boolean(expandedIds[item.taskId]));
  const toggleRowExpanded = (taskId: string) => {
    setExpandedIds((prev) => ({ ...prev, [taskId]: !prev[taskId] }));
  };

  return (
    <div className={className ? `pp-matter-queue-tray-wrap ${className}` : "pp-matter-queue-tray-wrap"}>
      <section
        className="pp-composer-queue-tray"
        data-multi={isMulti || undefined}
        data-collapsed={isMulti && collapsed ? "true" : undefined}
        data-has-expanded={hasExpandedItem || undefined}
        aria-label={tr("待执行消息队列", "Queued messages")}
        aria-live="polite"
      >
        {isMulti && (
          <div className="pp-queue-tray-head">
            <button
              type="button"
              className="pp-queue-tray-head-toggle"
              aria-expanded={!collapsed}
              onClick={() => setCollapsed((open) => !open)}
            >
              <QueueClockGlyph />
              <span className="pp-queue-tray-title">{tr("排队中", "Queued")}</span>
              <span className="pp-queue-tray-count pp-mono">{items.length}</span>
              <span className="pp-queue-tray-hint">
                {collapsed
                  ? tr("下一条：{summary}", "Next: {summary}", { summary: items[0]!.displaySummary })
                  : tr("本轮完成后依次执行", "Will run in order after this turn completes")}
              </span>
            </button>
            <button
              type="button"
              className="pp-queue-tray-collapse-btn"
              aria-expanded={!collapsed}
              onClick={() => setCollapsed((open) => !open)}
            >
              <span>{collapsed ? tr("展开", "Expand") : tr("收起", "Collapse")}</span>
              <svg
                className="pp-queue-tray-chev"
                data-collapsed={collapsed || undefined}
                width="11"
                height="11"
                viewBox="0 0 12 12"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.5"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <path d="m3 4.5 3 3 3-3" />
              </svg>
            </button>
          </div>
        )}

        {(!isMulti || !collapsed) && (
          <div className="pp-queue-tray-list" role="list">
            {items.map((item, idx) => {
              const isBusy = busyTaskId === item.taskId;
              const isAnyBusy = Boolean(busyTaskId);
              const isExpanded = Boolean(expandedIds[item.taskId]);
              const interveningAgent = item.interveningAgentId
                ? agentsById?.get(item.interveningAgentId)
                : undefined;
              const inlineAttachments = isExpanded ? item.attachments : item.attachments.slice(0, 2);
              const hiddenAttachmentCount = isExpanded
                ? 0
                : Math.max(0, item.attachments.length - inlineAttachments.length);
              const fallbackNameCount = item.attachments.length === 0 ? item.attachmentNames.length : 0;

              return (
                <div
                  key={item.taskId}
                  className="pp-queue-tray-item"
                  role="listitem"
                  data-expanded={isExpanded || undefined}
                  data-busy={isBusy || undefined}
                >
                  <div className="pp-queue-tray-item-main">
                    {isMulti ? (
                      <span
                        className="pp-queue-item-idx pp-mono"
                        data-next={idx === 0 || undefined}
                        aria-hidden="true"
                      >
                        {idx + 1}
                      </span>
                    ) : (
                      <span className="pp-queue-single-badge">
                        <QueueClockGlyph />
                        <span>{tr("排队中", "Queued")}</span>
                      </span>
                    )}

                    {interveningAgent && (
                      <span className="pp-queue-item-mention" title={tr("指定由 {name} 处理", "Assigned to {name}", { name: interveningAgent.name })}>
                        @{interveningAgent.name}
                      </span>
                    )}

                    {inlineAttachments.length > 0 && (
                      <div className="pp-queue-item-attachments">
                        {inlineAttachments.map((att) => (
                          <QueueAttachmentChip
                            key={att.id}
                            artifact={att}
                            onOpenPreview={onOpenPreview}
                          />
                        ))}
                        {hiddenAttachmentCount > 0 && (
                          <span className="pp-queue-att-more pp-mono">+{hiddenAttachmentCount}</span>
                        )}
                      </div>
                    )}

                    {fallbackNameCount > 0 && (
                      <span className="pp-queue-att-fallback" title={item.attachmentNames.join(tr("、", ", "))}>
                        📎 {fallbackNameCount === 1 ? item.attachmentNames[0] : tr("{count} 个附件", "{count} attachments", { count: fallbackNameCount })}
                      </span>
                    )}

                    <button
                      type="button"
                      className="pp-queue-item-text-btn"
                      aria-expanded={isExpanded}
                      title={isExpanded ? tr("点击收起", "Click to collapse") : item.displaySummary}
                      onClick={() => toggleRowExpanded(item.taskId)}
                    >
                      <span className="pp-queue-item-text">
                        {item.displaySummary}
                      </span>
                    </button>
                  </div>

                  <div className="pp-queue-item-actions">
                    {onPrioritize && (
                      <Tooltip
                        content={isBusy ? tr("正在发送…", "Sending…") : tr("直接发送", "Send now")}
                        placement="up"
                        renderAnchor={(props) => (
                          <button
                            {...props}
                            type="button"
                            className="pp-queue-action-btn pp-queue-action-icon pp-queue-action-send"
                            disabled={isAnyBusy}
                            aria-label={isBusy ? tr("正在发送", "Sending") : tr("直接发送", "Send now")}
                            onClick={() => { void onPrioritize(item.taskId); }}
                          >
                            {isBusy ? (
                              <svg
                                className="pp-queue-action-spinner"
                                width="12"
                                height="12"
                                viewBox="0 0 16 16"
                                fill="none"
                                stroke="currentColor"
                                strokeWidth="1.7"
                                strokeLinecap="round"
                                aria-hidden="true"
                              >
                                <path d="M8 2.5a5.5 5.5 0 1 1-4.8 2.8" />
                              </svg>
                            ) : (
                              <svg
                                width="12.5"
                                height="12.5"
                                viewBox="0 0 16 16"
                                fill="none"
                                stroke="currentColor"
                                strokeWidth="1.5"
                                strokeLinecap="round"
                                strokeLinejoin="round"
                                aria-hidden="true"
                              >
                                <path d="M13.6 2.4 7.4 8.6" />
                                <path d="M13.6 2.4 9.6 13.4 7.4 8.6 2.6 6.4 13.6 2.4Z" />
                              </svg>
                            )}
                          </button>
                        )}
                      />
                    )}

                    {item.canRestoreToComposer && onEditItem && (
                      <Tooltip
                        content={tr("撤回并放回输入框编辑", "Move back to input to edit")}
                        placement="up"
                        renderAnchor={(props) => (
                          <button
                            {...props}
                            type="button"
                            className="pp-queue-action-btn pp-queue-action-icon"
                            disabled={isAnyBusy}
                            aria-label={tr("放回输入框编辑", "Move back to input to edit")}
                            onClick={() => { void onEditItem(item); }}
                          >
                            <svg
                              width="12"
                              height="12"
                              viewBox="0 0 16 16"
                              fill="none"
                              stroke="currentColor"
                              strokeWidth="1.55"
                              strokeLinecap="round"
                              strokeLinejoin="round"
                              aria-hidden="true"
                            >
                              <path d="M11.3 2.7a1.55 1.55 0 0 1 2.2 2.2L6.1 12.3l-3.1.8.8-3.1 7.5-7.3Z" />
                            </svg>
                          </button>
                        )}
                      />
                    )}

                    {onCancel && (
                      <Tooltip
                        content={tr("取消排队", "Remove from queue")}
                        placement="up"
                        renderAnchor={(props) => (
                          <button
                            {...props}
                            type="button"
                            className="pp-queue-action-btn pp-queue-action-icon pp-queue-action-cancel"
                            disabled={isAnyBusy}
                            aria-label={tr("取消排队", "Remove from queue")}
                            onClick={() => { void onCancel(item.taskId); }}
                          >
                            <svg
                              width="12"
                              height="12"
                              viewBox="0 0 16 16"
                              fill="none"
                              stroke="currentColor"
                              strokeWidth="1.7"
                              strokeLinecap="round"
                              strokeLinejoin="round"
                              aria-hidden="true"
                            >
                              <path d="M4.5 4.5 11.5 11.5" />
                              <path d="M11.5 4.5 4.5 11.5" />
                            </svg>
                          </button>
                        )}
                      />
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
});
