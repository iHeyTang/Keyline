import { invoke } from "@tauri-apps/api/core";
import { useId, useRef, useState } from "react";
import type { MatterAutomationOrigin, MatterSignalOrigin } from "../../packages/agent/protocol.ts";
import { Popover } from "../../packages/ui/index.js";
import { useI18n } from "../shared/i18n";
import { describeScheduleRule } from "../shared/schedule-helpers";
import { formatAutomationTriggerTime, formatWatcherFolderLabel } from "./automation-view-model";
import { browserLinkHref } from "./browser-links";

interface MatterTriggerSourceProps {
  origin?: MatterSignalOrigin;
  automation?: MatterAutomationOrigin;
  fallbackTitle?: string;
  placement?: "up" | "down";
  onOpenLink?: (url: string) => void;
  onOpenRule?: () => void;
  onOpenHistory?: () => void;
  onChanged?: () => void;
}

export function MatterTriggerSource({
  origin,
  automation,
  fallbackTitle,
  placement,
  onOpenLink,
  onOpenRule,
  onOpenHistory,
  onChanged,
}: MatterTriggerSourceProps) {
  const { tr } = useI18n();
  const label = tr("触发来源", "Trigger source");
  const [open, setOpen] = useState(false);
  const contentId = useId();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const [status, setStatus] = useState<"idle" | "ignoring" | "ignored">("idle");
  const [error, setError] = useState<string | null>(null);

  if (!origin && !automation) return null;

  const batchCount = origin?.entityKey.startsWith(`batch:${origin.sourceId}:`)
    ? origin.title?.match(/ · 合并处理 (\d+) 条记录$/)?.[1]
    : undefined;
  const recordTitle = origin
    ? (batchCount
      ? tr("合并处理 {count} 条记录", "Grouped {count} records", { count: batchCount })
      : origin.title || origin.entityKey)
    : "";

  const automationKindLabel = automation
    ? (automation.kind === "schedule"
      ? tr("定时任务", "Scheduled Task")
      : automation.kind === "watcher"
        ? tr("文件夹监听", "Folder Watcher")
        : automation.kind === "github_watcher"
          ? tr("仓库监听", "Repository Watcher")
          : tr("事件触发", "Event Trigger"))
    : "";
  const automationRuleName = automation ? (automation.ruleTitle?.trim() || fallbackTitle?.trim() || "") : "";
  const title = origin
    ? (origin.flowTitle ? `${origin.flowTitle} · ${recordTitle}` : recordTitle)
    : (automationRuleName && automationRuleName !== automationKindLabel
      ? `${automationKindLabel} · ${automationRuleName}`
      : automationKindLabel);

  const metaLine = (() => {
    if (origin || !automation) return "";
    const parts: string[] = [];
    if (automation.kind === "schedule" && automation.scheduleCadence && automation.scheduleStartsAt !== undefined) {
      parts.push(describeScheduleRule({
        cadence: automation.scheduleCadence,
        startsAt: automation.scheduleStartsAt,
      }));
    } else if (automation.kind === "watcher" && automation.ruleTarget) {
      parts.push(formatWatcherFolderLabel(automation.ruleTarget));
    } else if (automation.kind === "github_watcher" && automation.ruleTarget) {
      parts.push(automation.ruleTarget);
    }
    if (automation.triggeredAt) {
      parts.push(tr("触发于 {time}", "Triggered {time}", {
        time: formatAutomationTriggerTime(automation.triggeredAt),
      }));
    }
    if (automation.ruleDeleted) {
      parts.push(tr("原规则已删除", "Original rule deleted"));
    } else if (automation.kind === "schedule" && automation.scheduleEnabled === false) {
      parts.push(tr("已暂停", "Paused"));
    }
    return parts.join(" · ");
  })();

  const recordUrl = origin && !batchCount ? origin.sourceUrl : undefined;
  const canIgnore = Boolean(origin && !onOpenRule && !batchCount);
  const showOpenRule = Boolean(onOpenRule && (origin || !automation?.ruleDeleted));
  const showOpenHistory = Boolean(!origin && onOpenHistory && !automation?.ruleDeleted);
  const hasActions = Boolean(recordUrl || showOpenRule || showOpenHistory || canIgnore);

  async function ignoreSource() {
    if (!origin || status !== "idle") return;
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
        {metaLine && <div className="pp-trigger-source-meta">{metaLine}</div>}
        {hasActions && (
          <div className="pp-trigger-source-actions">
            {recordUrl && (
              <button
                type="button"
                className="pp-text-link"
                data-browser-link-href={browserLinkHref(recordUrl)}
                onClick={() => onOpenLink ? onOpenLink(recordUrl) : window.open(recordUrl, "_blank")}
              >
                {tr("查看原记录 ↗", "View original ↗")}
              </button>
            )}
            {showOpenRule && (
              <button type="button" className="pp-text-link" onClick={() => {
                setOpen(false);
                triggerRef.current?.focus({ preventScroll: true });
                onOpenRule?.();
              }}>
                {tr("查看规则", "View rule")}
              </button>
            )}
            {showOpenHistory && (
              <button type="button" className="pp-text-link" onClick={() => {
                setOpen(false);
                triggerRef.current?.focus({ preventScroll: true });
                onOpenHistory?.();
              }}>
                {tr("运行历史", "Run history")}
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
        )}
        {error && <div className="pp-trigger-source-error" role="alert">{error}</div>}
      </div>
    </Popover>
  );
}
