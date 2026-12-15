import { Fragment, useEffect, useMemo, useState } from "react";
import { Button, Modal } from "../../packages/ui/index.js";
import type {
  AbnormalExitRecoveryItem,
  AbnormalExitRecoveryRecord,
} from "../../packages/agent/protocol.ts";
import {
  formatAbnormalExitItemBadge,
  formatAbnormalExitItemMeta,
  formatAbnormalExitModalCopy,
} from "../shared/abnormal-exit-recovery";
import "./abnormal-exit-recovery-modal.css";

export interface AbnormalExitRecoveryFailure {
  id: string;
  title: string;
  error: string;
}

export interface AbnormalExitRecoveryModalProps {
  open: boolean;
  record: AbnormalExitRecoveryRecord | null;
  showOrgBadge?: boolean;
  busy?: boolean;
  failures?: readonly AbnormalExitRecoveryFailure[];
  onResume: (selectedItemIds: string[]) => Promise<void> | void;
  onDismiss: () => Promise<void> | void;
  onInspectItem?: (item: AbnormalExitRecoveryItem) => Promise<void> | void;
}

const warnGlyph = (
  <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M8 2.1 14.2 13H1.8L8 2.1Z" />
    <path d="M8 6.1v3.3" />
    <circle cx="8" cy="11.35" r="0.65" fill="currentColor" stroke="none" />
  </svg>
);

export function AbnormalExitRecoveryModal({
  open,
  record,
  showOrgBadge = false,
  busy = false,
  failures = [],
  onResume,
  onDismiss,
  onInspectItem,
}: AbnormalExitRecoveryModalProps) {
  const [selectedIds, setSelectedIds] = useState<string[]>([]);

  const itemIdSignature = useMemo(
    () => (record ? `${record.recoveryId}:${record.items.map((item) => item.id).join(",")}` : ""),
    [record],
  );

  useEffect(() => {
    if (!open || !record) return;
    setSelectedIds(record.items.map((item) => item.id));
  }, [open, itemIdSignature]);

  const selectedSet = useMemo(() => new Set(selectedIds), [selectedIds]);
  const failureById = useMemo(
    () => new Map(failures.map((item) => [item.id, item.error])),
    [failures],
  );

  if (!open || !record || record.items.length === 0) return null;

  const total = record.items.length;
  const allSelected = selectedIds.length === total;
  const copy = formatAbnormalExitModalCopy(record, selectedIds.length, busy);

  const toggleItem = (id: string) => {
    if (busy) return;
    setSelectedIds((prev) => (prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]));
  };

  const toggleAll = () => {
    if (busy) return;
    setSelectedIds(allSelected ? [] : record.items.map((item) => item.id));
  };

  return (
    <Modal
      open={open}
      title={copy.title}
      description={copy.description}
      className="pp-crash-recovery-modal"
      onCancel={() => {
        if (!busy) void onDismiss();
      }}
      actions={(
        <>
          <Button
            variant="text"
            disabled={busy}
            onClick={() => {
              if (!busy) void onDismiss();
            }}
          >
            {copy.secondaryLabel}
          </Button>
          <Button
            variant="filled"
            className="agent-modal-primary"
            disabled={busy || selectedIds.length === 0}
            onClick={() => {
              if (!busy && selectedIds.length > 0) {
                void onResume(selectedIds);
              }
            }}
          >
            {copy.primaryLabel}
          </Button>
        </>
      )}
    >
      <div className="pp-crash-recovery-body">
        <div className="pp-crash-recovery-banner">
          <div className="pp-crash-recovery-banner-left">
            <span className="pp-crash-recovery-warn-icon">{warnGlyph}</span>
            <span className="pp-crash-recovery-banner-text">
              共检测到 {total} 个中断任务
              {total > 1 ? ` · 已选 ${selectedIds.length} 项` : ""}
            </span>
          </div>
          {total > 1 && (
            <button
              type="button"
              className="pp-crash-recovery-select-toggle"
              disabled={busy}
              onClick={toggleAll}
            >
              {allSelected ? "取消全选" : "全选"}
            </button>
          )}
        </div>

        {failures.length > 0 && (
          <div className="pp-crash-recovery-alert" role="alert">
            有 {failures.length} 个任务恢复失败，请检查下方提示后重试或暂不继续。
          </div>
        )}

        <div className="pp-crash-recovery-list" role="list">
          {record.items.map((item) => {
            const checked = selectedSet.has(item.id);
            const metaParts = formatAbnormalExitItemMeta(item, showOrgBadge);
            const itemError = failureById.get(item.id);
            return (
              <div
                key={item.id}
                role="listitem"
                className="pp-crash-recovery-item"
                data-selected={checked || undefined}
              >
                <label className="pp-crash-recovery-item-main">
                  <input
                    type="checkbox"
                    className="keyline-checkbox"
                    checked={checked}
                    disabled={busy}
                    onChange={() => toggleItem(item.id)}
                  />
                  <span className="pp-crash-recovery-item-copy">
                    <span className="pp-crash-recovery-item-head">
                      <span className="pp-crash-recovery-kind-badge" data-kind={item.kind}>
                        {formatAbnormalExitItemBadge(item)}
                      </span>
                      <span className="pp-crash-recovery-item-title">{item.title}</span>
                    </span>
                    {metaParts.length > 0 && (
                      <span className="pp-crash-recovery-item-meta">
                        {metaParts.map((part, idx) => (
                          <Fragment key={`${item.id}:meta:${idx}`}>
                            {idx > 0 && <span className="pp-crash-recovery-meta-sep" aria-hidden="true">·</span>}
                            <span>{part}</span>
                          </Fragment>
                        ))}
                      </span>
                    )}
                    {itemError && (
                      <p className="pp-crash-recovery-item-error">{itemError}</p>
                    )}
                  </span>
                </label>
                {onInspectItem && (
                  <button
                    type="button"
                    className="pp-crash-recovery-inspect-btn"
                    disabled={busy}
                    onClick={() => {
                      void onInspectItem(item);
                    }}
                  >
                    查看
                  </button>
                )}
              </div>
            );
          })}
        </div>
      </div>
    </Modal>
  );
}
