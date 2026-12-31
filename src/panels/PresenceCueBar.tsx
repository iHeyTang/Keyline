import { memo, useState } from "react";
import type { PresenceCue, PresenceQuickReply } from "../../packages/agent/protocol.ts";
import { useI18n } from "../shared/i18n";
import "./presence-cue.css";

export interface PresenceCueBarProps {
  cue: PresenceCue;
  partnerName?: string | null;
  /** When true (e.g. user is actively typing a task), yield gracefully without blocking input. */
  yielding?: boolean;
  busy?: boolean;
  onQuickReply: (cue: PresenceCue, option: PresenceQuickReply) => void;
  onDismiss: (cue: PresenceCue) => void;
}

const MOOD_DOT_TONE: Record<PresenceCue["mood"], string> = {
  warm: "warm",
  calm: "calm",
  focused: "focused",
  playful: "playful",
  gentle: "gentle",
};

/**
 * Ephemeral L1 companion cue bar shown gently above the primary partner composer.
 * Never creates unread badges or writes to chat history until the user actively engages (L1 -> L2).
 */
export const PresenceCueBar = memo(function PresenceCueBar({
  cue,
  partnerName,
  yielding = false,
  busy = false,
  onQuickReply,
  onDismiss,
}: PresenceCueBarProps) {
  const { tr } = useI18n();
  const [exiting, setExiting] = useState(false);

  if (yielding) return null;

  const handleOption = (option: PresenceQuickReply) => {
    if (busy || exiting) return;
    if (option.action !== "reply") {
      setExiting(true);
    }
    onQuickReply(cue, option);
  };

  const handleDismiss = () => {
    if (busy || exiting) return;
    setExiting(true);
    onDismiss(cue);
  };

  return (
    <div
      className="pp-presence-cue-wrap"
      data-exiting={exiting || undefined}
      role="status"
      aria-live="polite"
      aria-label={tr("{name} 轻声搭话", "{name} says", { name: partnerName || tr("伙伴", "Partner") })}
    >
      <div className="pp-presence-cue-bar" data-mood={MOOD_DOT_TONE[cue.mood] ?? "warm"}>
        <div className="pp-presence-cue-lead">
          <span className="pp-presence-cue-dot" aria-hidden="true" />
          <span className="pp-presence-cue-text">{cue.text}</span>
        </div>
        <div className="pp-presence-cue-actions">
          {cue.quickReplies.slice(0, 2).map((opt, idx) => (
            <button
              key={opt.id}
              type="button"
              disabled={busy}
              className="pp-presence-cue-pill"
              data-primary={opt.action === "reply" && idx === 0 ? "true" : undefined}
              onClick={() => handleOption(opt)}
            >
              {opt.label}
            </button>
          ))}
          <button
            type="button"
            disabled={busy}
            className="pp-presence-cue-close"
            title={tr("先收起", "Dismiss")}
            aria-label={tr("先收起", "Dismiss")}
            onClick={handleDismiss}
          >
            <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round">
              <path d="M3 3l6 6M9 3L3 9" />
            </svg>
          </button>
        </div>
      </div>
    </div>
  );
});
