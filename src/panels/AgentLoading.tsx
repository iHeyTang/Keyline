import type { CSSProperties } from "react";
import "./agent-loading.css";

export type AgentLoadingVariant = "conversation" | "minimal";

export function AgentLoading({
  label,
  variant = "conversation",
}: {
  label: string;
  variant?: AgentLoadingVariant;
}) {
  if (variant === "minimal") {
    return (
      <div className="agent-loading" data-variant="minimal" role="status">
        <span className="agent-loading-label">{label}</span>
        <span className="agent-loading-track" aria-hidden="true" />
      </div>
    );
  }

  return (
    <div className="agent-loading" data-variant="conversation" role="status">
      <div className="agent-loading-stage">
        <div className="agent-loading-skeleton" aria-hidden="true">
          <div className="agent-loading-turn is-user" style={{ "--agent-shimmer-delay": "0ms" } as CSSProperties}>
            <span className="agent-loading-bone is-bubble-lg" />
          </div>
          <div className="agent-loading-turn is-assistant" style={{ "--agent-shimmer-delay": "90ms" } as CSSProperties}>
            <div className="agent-loading-speaker">
              <span className="agent-loading-bone is-avatar" />
              <span className="agent-loading-bone is-name" />
            </div>
            <div className="agent-loading-lines">
              <span className="agent-loading-bone" style={{ width: "84%" }} />
              <span className="agent-loading-bone" style={{ width: "93%" }} />
              <span className="agent-loading-bone" style={{ width: "54%" }} />
            </div>
          </div>
          <div className="agent-loading-turn is-user" style={{ "--agent-shimmer-delay": "180ms" } as CSSProperties}>
            <span className="agent-loading-bone is-bubble-sm" />
          </div>
          <div className="agent-loading-turn is-assistant is-secondary" style={{ "--agent-shimmer-delay": "270ms" } as CSSProperties}>
            <div className="agent-loading-speaker">
              <span className="agent-loading-bone is-avatar" />
              <span className="agent-loading-bone is-name-sm" />
            </div>
            <div className="agent-loading-lines">
              <span className="agent-loading-bone" style={{ width: "72%" }} />
              <span className="agent-loading-bone" style={{ width: "42%" }} />
            </div>
          </div>
        </div>
        <div className="agent-loading-caption">
          <span className="agent-loading-dots" aria-hidden="true">
            <i /><i /><i />
          </span>
          <span className="agent-loading-label">{label}</span>
        </div>
      </div>
    </div>
  );
}
