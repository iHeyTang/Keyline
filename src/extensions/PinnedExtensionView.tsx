import { useEffect, useState, type ReactElement } from "react";
import { invoke } from "@tauri-apps/api/core";
import { loadRegisteredExtensions, restorePinnedPackageView } from "./registry";
import { PinnedRaycastView } from "./raycast/PinnedRaycastView";
import type { PinnedExtensionLaunch } from "./pinned-extension";
import "./pinned-extension.css";

export function PinnedExtensionView() {
  const [view, setView] = useState<ReactElement>();
  const [error, setError] = useState("");

  useEffect(() => {
    let active = true;
    const showError = (failure: unknown) => {
      if (active) setError(failure instanceof Error ? failure.message
        : typeof failure === "string" ? failure : "无法打开这个扩展。");
    };
    const onClose = () => { void invoke("close_pinned_extension").catch(showError); };

    void (async () => {
      const launch = await invoke<PinnedExtensionLaunch>("take_pinned_extension");
      if (launch.kind === "raycast") {
        if (active) setView(<PinnedRaycastView view={{
          command: launch.command, arguments: launch.arguments, result: launch.result, session: launch.sourceSession,
        }} onClose={onClose} />);
        return;
      }
      const extensions = await loadRegisteredExtensions(launch.command.extensionId);
      const action = restorePinnedPackageView(extensions, launch);
      if (!action) throw new Error("扩展已停用或移除。");
      if (active) setView(action.render({ surface: "pinned", onBack: onClose }));
    })().catch(showError);
    return () => { active = false; };
  }, []);

  return <div className="pinned-extension-view">
    {error ? <p className="action-error" role="alert">{error}</p> : view ?? <p className="empty-state" role="status">正在打开扩展…</p>}
  </div>;
}
