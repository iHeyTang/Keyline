import { useId } from "react";
import { useI18n } from "./i18n";
import "./workspace-loading.css";

// The lazy fallback and data loader mount separately. Share the document clock
// so the subtle mark breathing and loading shimmer stay continuous through handoff.
function syncLoadingMotion(node: HTMLDivElement | null) {
  if (!node?.getAnimations) return;
  for (const animation of node.getAnimations({ subtree: true })) animation.startTime = 0;
}

export function WorkspaceLoading({ label }: { label?: string }) {
  const { tr } = useI18n();
  const scopeId = `kl-loading-${useId().replace(/[^a-zA-Z0-9_-]/g, "")}`;
  const bodyGradientId = `${scopeId}-mallow-body`;
  const faceMaskId = `${scopeId}-mallow-face`;

  return (
    <div ref={syncLoadingMotion} className="kl-workspace-loading" role="status" data-tauri-drag-region>
      <div className="kl-workspace-mark" aria-hidden="true">
        <svg viewBox="10 23 80 55" aria-hidden="true">
          <defs>
            <radialGradient id={bodyGradientId} cx="38%" cy="22%" r="74%">
              <stop offset="0%" stopColor="var(--kl-loading-mallow-hi)" />
              <stop offset="54%" stopColor="var(--kl-loading-mallow-mid)" />
              <stop offset="100%" stopColor="var(--kl-loading-mallow-lo)" />
            </radialGradient>
            <mask id={faceMaskId}>
              <rect x="10" y="23" width="80" height="55" fill="#FFFFFF" />
              <ellipse cx="34.523" cy="47.216" rx="3.247" ry="3.851" fill="#000000" />
              <path
                d="M60.041 49.677 Q65.478 40.506 70.914 49.677"
                fill="none"
                stroke="#000000"
                strokeWidth="4.983"
                strokeLinecap="round"
              />
            </mask>
          </defs>
          <path
            d="M50 25.633 C72.273 25.633 87.75 39.115 87.75 57.091 C87.75 72.321 76.048 75.567 50 75.567 C23.952 75.567 12.25 72.321 12.25 57.091 C12.25 39.115 27.727 25.633 50 25.633 Z"
            fill={`url(#${bodyGradientId})`}
            mask={`url(#${faceMaskId})`}
          />
        </svg>
      </div>
      <strong className="kl-workspace-loading-brand">Keyline</strong>
      <span className="kl-workspace-loading-label">
        {label ?? tr("正在加载工作空间", "Loading workspace")}
      </span>
      <div className="kl-workspace-loading-track" aria-hidden="true" />
    </div>
  );
}
