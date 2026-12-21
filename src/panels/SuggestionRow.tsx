import { useId, useRef, useState, type ReactNode, type RefObject } from "react";
import { useI18n } from "../shared/i18n";
import type { ProactiveKind } from "../../packages/agent/proactive-types.ts";
import "./proactive-help.css";

const paths = {
  calculator: "M4 2.5h12v15H4z M7 6h6 M7 10h.2m2.7 0h.2m2.7 0h.2 M7 13.5h.2m2.7 0h.2m2.7 0h.2",
  partner: "M13 6a3 3 0 1 1-6 0 3 3 0 0 1 6 0ZM3.5 17a6.5 5.5 0 0 1 13 0",
  schedule: "M17.5 10A7.5 7.5 0 1 1 2.5 10a7.5 7.5 0 1 1 15 0ZM10 5.8v4.4l3 1.8",
  shortcut: "M7 5 2.5 10 7 15m6-10 4.5 5-4.5 5m-2-11L9 16",
  skill: "M3 4h5a2 2 0 0 1 2 2v11a2 2 0 0 0-2-2H3ZM17 4h-5a2 2 0 0 0-2 2v11a2 2 0 0 1 2-2h5Z",
  watcher: "M2 6a2 2 0 0 1 2-2h4l2 2h6a2 2 0 0 1 2 2v7a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1Z",
  tool: "M3 3h5v5H3zM12 3h5v5h-5zM3 12h5v5H3zM12 14.5h5M14.5 12v5",
  rule: "M3 6h3m4 0h7M3 14h7m4 0h3M10 6a2 2 0 1 1-4 0 2 2 0 0 1 4 0ZM14 14a2 2 0 1 1-4 0 2 2 0 0 1 4 0Z",
};

type Props = {
  badge?: RefObject<HTMLDivElement | null>;
  kind: ProactiveKind | "rule";
  title: string;
  action: string;
  reason?: string;
  detail?: ReactNode;
  expanded?: boolean;
  disabled?: boolean;
  onAction: () => void;
  onDismiss: () => void;
  onNever?: () => void;
  updated?: boolean;
};

// Keep the optional explanation in the message flow so it can wrap and scroll
// even when a task is open in a narrow split pane.
export function SuggestionRow({ badge, kind, title, action, reason, detail, disabled,
  expanded, onAction, onDismiss, onNever, updated }: Props) {
  const { tr } = useI18n();
  const [more, setMore] = useState(false);
  const detailsId = useId();
  const anchor = useRef<HTMLButtonElement>(null);
  const close = updated ? tr("关闭", "Close") : tr("暂不需要，14 天内不再建议", "Dismiss for 14 days");
  const explanation = tr("建议原因与选项", "Reason and options");
  return <>
    <div className="ph-summary" ref={badge}>
      <svg className="ph-symbol" viewBox="0 0 20 20" width="16" height="16" fill="none" stroke="currentColor"
        strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={paths[kind]} /></svg>
      <button type="button" className={kind === "rule" ? "ph-toggle ph-trigger-review" : "ph-toggle"}
        disabled={disabled} aria-expanded={expanded} onClick={onAction}>
        <span>{title}</span><span className="ph-action">{action}</span>
      </button>
      <div className="ph-controls">
        {onNever && <button type="button" ref={anchor} title={explanation} aria-label={explanation}
          aria-expanded={more} aria-controls={detailsId} disabled={disabled} onKeyDown={event => {
            if (more && event.key === "Escape") {
              event.stopPropagation();
              setMore(false);
            }
          }} onClick={() => setMore(!more)}>
          <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
            {[3,8,13].map(x => <circle key={x} cx={x} cy="8" r="1.15" />)}
          </svg>
        </button>}
        <button type="button" className="ph-dismiss" title={close} aria-label={close} disabled={disabled} onClick={onDismiss}>
          <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5"
            strokeLinecap="round" aria-hidden="true"><path d="M4 4l8 8M4 12l8-8" /></svg>
        </button>
      </div>
    </div>
    {(onNever || detail) && <div className="ph-reason" id={detailsId} hidden={!more && !detail && !expanded}
      onKeyDown={e => {
        if (more && e.key === "Escape") {
          e.stopPropagation();
          setMore(false);
          anchor.current?.focus();
        }
      }}>
      {reason && <div>{reason}</div>}
      {detail}
      {more && onNever && <button type="button" className="ph-never" disabled={disabled} onClick={onNever}>
        {tr("不再建议这类工作", "Don't suggest this again")}
      </button>}
    </div>}
  </>;
}
