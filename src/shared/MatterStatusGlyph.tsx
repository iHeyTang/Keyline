import type { MatterStatusIconKind } from "./matter-disposition";

export function PauseCircleGlyph({ size, className, tone }: {
  size: number;
  className?: string;
  tone?: "muted" | "warn";
}) {
  return (
    <svg className={className} data-tone={tone} width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" aria-hidden="true">
      <circle cx="8" cy="8" r="6.25" strokeWidth="1.45" />
      <path d="M6.4 5.5v5M9.6 5.5v5" strokeWidth="1.5" strokeLinecap="round" />
    </svg>
  );
}

export function MatterStatusGlyph({ kind }: { kind: MatterStatusIconKind }) {
  if (kind === "closed") {
    return (
      <svg className="pp-subtask-status-icon" data-tone="done" width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <circle cx="8" cy="8" r="6.25" stroke="currentColor" strokeWidth="1.45" />
        <path d="M5.2 8.2 7.1 10.1 10.9 6.1" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    );
  }
  if (kind === "unseen_reply") {
    return (
      <svg className="pp-subtask-status-icon" data-tone="ready" width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <circle cx="8" cy="8" r="6.25" fill="currentColor" fillOpacity="0.14" stroke="currentColor" strokeWidth="1.45" />
        <circle cx="8" cy="8" r="2.75" fill="currentColor" />
      </svg>
    );
  }
  if (kind === "seen_pending") {
    return (
      <svg className="pp-subtask-status-icon" data-tone="purple" width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <circle cx="8" cy="8" r="6.25" stroke="currentColor" strokeWidth="1.45" />
      </svg>
    );
  }
  if (kind === "decision") {
    return (
      <svg className="pp-subtask-status-icon" data-tone="warn" width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <circle cx="8" cy="8" r="6.25" stroke="currentColor" strokeWidth="1.45" />
        <path d="M8 5.1v3.4" stroke="currentColor" strokeWidth="1.55" strokeLinecap="round" />
        <circle cx="8" cy="10.9" r="0.95" fill="currentColor" />
      </svg>
    );
  }
  if (kind === "shelved" || kind === "interrupted") {
    return <PauseCircleGlyph className="pp-subtask-status-icon" size={15} tone={kind === "shelved" ? "muted" : "warn"} />;
  }
  if (kind === "waiting") {
    return (
      <svg className="pp-subtask-status-icon" data-tone="muted" width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <circle cx="8" cy="8" r="6.25" stroke="currentColor" strokeWidth="1.45" />
        <path d="M8 4.9v3.2l2.2 1.3" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    );
  }
  if (kind === "cancelled") {
    return (
      <svg className="pp-subtask-status-icon" data-tone="muted" width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <circle cx="8" cy="8" r="6.25" stroke="currentColor" strokeWidth="1.4" />
        <path d="M5.5 8h5" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
      </svg>
    );
  }
  return (
    <svg className="pp-subtask-status-icon" data-tone="busy" width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <circle cx="8" cy="8" r="6.25" stroke="currentColor" strokeWidth="1.45" strokeDasharray="3.2 2.4" />
      <circle cx="8" cy="8" r="2.1" fill="currentColor" />
    </svg>
  );
}
