import mallow from "../../src-tauri/icons/Keyline.icon/Assets/Mallow.svg?inline";
import { useI18n } from "./i18n";
import "./workspace-loading.css";

// The lazy fallback and data loader mount separately. Share the document clock
// so the sweep and the mascot keep moving through the handoff.
function syncLoadingMotion(node: HTMLDivElement | null) {
  if (!node?.getAnimations) return;
  for (const animation of node.getAnimations({ subtree: true })) animation.startTime = 0;
}

export function WorkspaceLoading({ label }: { label?: string }) {
  const { tr } = useI18n();
  return (
    <div ref={syncLoadingMotion} className="kl-workspace-loading" role="status" data-tauri-drag-region>
      <div className="kl-workspace-mallow" aria-hidden="true">
        <img src={mallow} width="104" height="104" alt="" draggable={false} />
        <svg viewBox="0 0 160 104" fill="currentColor">
          <path d="M126 8Q127 18 136 19Q127 20 126 30Q125 20 116 19Q125 18 126 8Z" />
          <path opacity=".55" d="M140 29Q141 34 145 35Q141 36 140 41Q139 36 135 35Q139 34 140 29Z" />
          <path opacity=".7" d="M22 48Q23 55 29 56Q23 57 22 64Q21 57 15 56Q21 55 22 48Z" />
        </svg>
      </div>
      <strong>Keyline</strong>
      <span>{label ?? tr("正在加载工作空间", "Loading workspace")}</span>
      <div className="kl-workspace-loading-track" aria-hidden="true" />
    </div>
  );
}
