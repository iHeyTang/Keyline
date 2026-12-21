import { invoke } from "@tauri-apps/api/core";
import { useId, useRef, useState } from "react";
import type { MatterSignalOrigin } from "../../packages/agent/protocol.ts";
import { Popover } from "../../packages/ui/index.js";
import { useI18n } from "../shared/i18n";

interface MatterTriggerSourceProps {
  origin: MatterSignalOrigin;
  placement?: "up" | "down";
  onOpenLink?: (url: string) => void;
  onOpenRule?: () => void;
  onChanged?: () => void;
}

export function MatterTriggerSource({ origin, placement, onOpenLink, onOpenRule, onChanged }: MatterTriggerSourceProps) {
  const { tr } = useI18n();
  const label = tr("触发来源", "Trigger source");
  const [open, setOpen] = useState(false);
  const contentId = useId();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const [status, setStatus] = useState<"idle" | "ignoring" | "ignored">("idle");
  const [error, setError] = useState<string | null>(null);
  const batchCount = origin.entityKey.startsWith(`batch:${origin.sourceId}:`)
    ? origin.title?.match(/ · 合并处理 (\d+) 条记录$/)?.[1]
    : undefined;
  const recordTitle = batchCount
    ? tr("合并处理 {count} 条记录", "Grouped {count} records", { count: batchCount })
    : origin.title || origin.entityKey;
  const title = origin.flowTitle ? `${origin.flowTitle} · ${recordTitle}` : recordTitle;
  const recordUrl = batchCount ? undefined : origin.sourceUrl;
  const canIgnore = !onOpenRule && !batchCount;

  async function ignoreSource() {
    if (status !== "idle") return;
    setStatus("ignoring");
    setError(null);
    try {
      await invoke("agent_workspace_rpc", {
        method: "signal_flow_entity_set_status",
        args: { sourceId: origin.sourceId, entityKey: origin.entityKey, status: "ignored" },
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setStatus("idle");
      return;
    }
    setStatus("ignored");
    onChanged?.();
  }

  return (
    <Popover
      open={open}
      placement={placement}
      contentClassName="pp-trigger-source-popover"
      onDismiss={(reason) => {
        setOpen(false);
        if (reason === "escape") triggerRef.current?.focus({ preventScroll: true });
      }}
      anchor={(
        <button
          type="button"
          ref={triggerRef}
          className="pp-composer-lifecycle-btn pp-trigger-source-btn"
          data-open={open || undefined}
          aria-expanded={open}
          aria-controls={contentId}
          onClick={(event) => {
            event.currentTarget.focus({ preventScroll: true });
            setOpen((current) => !current);
          }}
        >
          {label}
          <span className="pp-trigger-source-chevron" aria-hidden="true" />
        </button>
      )}
    >
      <div id={contentId}>
        <div className="pp-trigger-source-title">{title}</div>
        <div className="pp-trigger-source-actions">
          {recordUrl && (
            <button
              type="button"
              className="pp-text-link"
              onClick={() => onOpenLink ? onOpenLink(recordUrl) : window.open(recordUrl, "_blank")}
            >
              {tr("查看原记录 ↗", "View original ↗")}
            </button>
          )}
          {onOpenRule && (
            <button type="button" className="pp-text-link" onClick={() => {
              setOpen(false);
              triggerRef.current?.focus({ preventScroll: true });
              onOpenRule();
            }}>
              {tr("查看规则", "View rule")}
            </button>
          )}
          {canIgnore && (status === "ignored" ? (
            <span role="status" title={tr("后续轮询不再重复触发", "Future polls will skip this record")}>
              {tr("已标记忽略", "Ignored")}
            </span>
          ) : (
            <button
              type="button"
              className="pp-text-link"
              disabled={status === "ignoring"}
              title={tr("后续轮询将跳过这条记录", "Skip this record in future polls")}
              onClick={() => { void ignoreSource(); }}
            >
              {tr("忽略这条记录", "Ignore record")}
            </button>
          ))}
        </div>
        {error && <div className="pp-trigger-source-error" role="alert">{error}</div>}
      </div>
    </Popover>
  );
}
