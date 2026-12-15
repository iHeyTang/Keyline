import { useState } from "react";
import type { RuntimeProviderRecord } from "../../packages/agent/protocol.ts";
import {
  StreamCard,
  StreamCardAction,
  StreamCardFooter,
  StreamCardPill,
} from "../shared/StreamCard";
import {
  classifyRuntimeAnomaly,
  type RuntimeAnomalyKind,
  type RuntimeAnomalyStatus,
} from "../shared/runtime-recovery";
import "./runtime-recovery-card.css";

export interface RuntimeRecoveryCardProps {
  status: RuntimeAnomalyStatus;
  error?: string | null;
  busy?: boolean;
  onContinue: () => Promise<void> | void;
  availableProviders?: readonly RuntimeProviderRecord[];
  currentProviderId?: string;
  onRetryWithProvider?: (providerId: string) => Promise<void> | void;
}

function RecoveryGlyph({ kind }: { kind: RuntimeAnomalyKind }) {
  if (kind === "interrupted") {
    return (
      <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <circle cx="8" cy="8" r="6.25" />
        <path d="M6.4 5.7v4.6M9.6 5.7v4.6" />
      </svg>
    );
  }
  if (kind === "network") {
    return (
      <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M2.4 6.5a8.2 8.2 0 0 1 11.2 0" />
        <path d="M4.8 9.2a4.8 4.8 0 0 1 6.4 0" />
        <circle cx="8" cy="12" r="0.85" fill="currentColor" stroke="none" />
        <path d="M3 13 13 3" />
      </svg>
    );
  }
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="8" cy="8" r="6.25" />
      <path d="M8 5.1v3.4" />
      <circle cx="8" cy="11" r="0.7" fill="currentColor" stroke="none" />
    </svg>
  );
}

const playGlyph = (
  <svg width="10" height="10" viewBox="0 0 12 12" fill="currentColor" aria-hidden="true">
    <path d="M3.1 2.05a.75.75 0 0 1 1.14-.64l5.85 3.65a.75.75 0 0 1 0 1.28L4.24 9.99a.75.75 0 0 1-1.14-.64V2.05Z" />
  </svg>
);

export function RuntimeRecoveryCard({
  status,
  error,
  busy = false,
  onContinue,
  availableProviders = [],
  currentProviderId,
  onRetryWithProvider,
}: RuntimeRecoveryCardProps) {
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const [enginePickerOpen, setEnginePickerOpen] = useState(false);

  const info = classifyRuntimeAnomaly(status, error);
  const canSwitchEngine = Boolean(onRetryWithProvider) && availableProviders.length >= 2;
  const isBusy = busy || activeKey !== null;

  const runAction = async (key: string, fn: () => Promise<void> | void) => {
    if (isBusy) return;
    setActiveKey(key);
    try {
      await fn();
    } finally {
      setActiveKey((curr) => (curr === key ? null : curr));
    }
  };

  return (
    <StreamCard
      as="section"
      category="handoff"
      tone={info.severity === "error" ? "attention" : "neutral"}
      size="fill"
      className="pp-recovery-stream-card"
      aria-label={info.title}
    >
      <div className="pp-recovery-top">
        <span className="pp-recovery-icon" data-tone={info.severity} aria-hidden="true">
          <RecoveryGlyph kind={info.kind} />
        </span>
        <div className="pp-recovery-copy">
          <div className="pp-recovery-title-row">
            <span className="pp-recovery-title">{info.title}</span>
            <StreamCardPill tone={info.pillTone} className="pp-recovery-pill">
              <span className="pp-dot" data-state={info.pillDotState} aria-hidden="true" />
              <span>{info.pillLabel}</span>
            </StreamCardPill>
          </div>
          <p className="pp-recovery-desc">{info.description}</p>
          {info.technicalDetail && (
            <details className="pp-recovery-details">
              <summary>查看技术详情</summary>
              <pre>{info.technicalDetail}</pre>
            </details>
          )}
        </div>
      </div>

      <StreamCardFooter className="pp-recovery-footer">
        <div className="pp-recovery-actions">
          <StreamCardAction
            tone="primary"
            disabled={isBusy}
            onClick={() => { void runAction("continue", onContinue); }}
          >
            {playGlyph}
            <span>{activeKey === "continue" ? "恢复中…" : info.primaryLabel}</span>
          </StreamCardAction>
          {canSwitchEngine && (
            <StreamCardAction
              tone="secondary"
              disabled={isBusy}
              data-active={enginePickerOpen ? "true" : undefined}
              onClick={() => setEnginePickerOpen((open) => !open)}
            >
              换引擎重试
            </StreamCardAction>
          )}
        </div>
      </StreamCardFooter>

      {enginePickerOpen && canSwitchEngine && onRetryWithProvider && (
        <div className="pp-recovery-engine-drawer">
          <span className="pp-recovery-engine-label">选择引擎继续：</span>
          {availableProviders.map((provider) => {
            const isCurrent = currentProviderId === provider.id;
            const key = `engine:${provider.id}`;
            return (
              <StreamCardAction
                key={provider.id}
                tone="secondary"
                size="sm"
                disabled={isBusy}
                onClick={() => {
                  setEnginePickerOpen(false);
                  void runAction(key, () => onRetryWithProvider(provider.id));
                }}
              >
                {activeKey === key ? "派发中…" : `${provider.name}${isCurrent ? "（当前）" : ""}`}
              </StreamCardAction>
            );
          })}
        </div>
      )}
    </StreamCard>
  );
}
