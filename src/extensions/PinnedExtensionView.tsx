import { useEffect, useState, type ReactElement } from "react";
import { invoke } from "@tauri-apps/api/core";
import type { JsonValue } from "../../packages/sdk/index.js";
import { formatExtensionStateForAgent } from "../shared/quick-tools";
import { AgentHandoffNavigation, ExtensionViewHeader, PinnedWindowTopmost } from "./ExtensionViewHeader";
import { loadRegisteredExtensions, restorePinnedPackageView } from "./registry";
import { PinnedRaycastView } from "./raycast/PinnedRaycastView";
import type { PinnedExtensionLaunch } from "./pinned-extension";

export function PinnedExtensionView() {
  const [view, setView] = useState<ReactElement>();
  const [error, setError] = useState("");
  const [title, setTitle] = useState("扩展");
  const [alwaysOnTop, setAlwaysOnTop] = useState(false);
  const onClose = () => {
    void invoke("close_pinned_extension").catch(() => setError("无法关闭扩展窗口。"));
  };
  const handoffToAgent = (viewTitle: string, state?: JsonValue) => {
    const draftText = formatExtensionStateForAgent(viewTitle, state);
    void invoke("agent_workspace_open", { target: { draftText } }).catch(() => {
      setError("无法打开智能体工作台。");
    });
  };

  useEffect(() => {
    let active = true;
    const showError = (failure: unknown) => {
      if (active) setError(failure instanceof Error ? failure.message
        : typeof failure === "string" ? failure : "无法打开这个扩展。");
    };
    void (async () => {
      const launch = await invoke<PinnedExtensionLaunch>("take_pinned_extension");
      if (!active) return;
      if (launch.kind === "raycast") {
        setView(<PinnedRaycastView view={{
          command: launch.command, arguments: launch.arguments, result: launch.result, session: launch.sourceSession,
        }} onClose={onClose} />);
        return;
      }
      setTitle(launch.command.title);
      const extensions = await loadRegisteredExtensions(launch.command.extensionId);
      const action = restorePinnedPackageView(extensions, launch);
      if (!action) throw new Error("扩展已停用或移除。");
      if (active) setView(action.render({ surface: "pinned", onBack: onClose }));
    })().catch(showError);
    return () => { active = false; };
  }, []);

  if (view && !error) return (
    <AgentHandoffNavigation value={{ handoff: handoffToAgent }}>
      <PinnedWindowTopmost.Provider value={{ enabled: alwaysOnTop, setEnabled: setAlwaysOnTop }}>
        {view}
      </PinnedWindowTopmost.Provider>
    </AgentHandoffNavigation>
  );
  return <main className="launcher">
    <ExtensionViewHeader title={title} onBack={onClose} pinned />
    {error ? <p className="action-error keyline-error-text" role="alert">{error}</p> :
      <p className="empty-state" role="status">正在打开扩展…</p>}
  </main>;
}
