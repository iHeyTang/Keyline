import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { useCallback, useLayoutEffect, useState } from "react";
import { createPortal } from "react-dom";
import { deviceDisplayName } from "../shared/cloud-presentation";
import { useI18n } from "../shared/i18n";
import { WorkspaceLoading } from "../shared/WorkspaceLoading";
import { RemoteSession, type RemoteFrame, type RemoteWorkbenchProps, type RemoteWorkspaceEvent } from "./remote-session";
import "./styles/remote-workbench.css";

// The bundled, same-origin workbench has its own React tree, keyboard handlers,
// editor cache and event stream. Keep the local tree mounted but noninteractive.
export function RemoteWorkbench(props: RemoteWorkbenchProps) {
  const { tr } = useI18n();
  const [session] = useState(() => new RemoteSession(props, invoke));
  const [ready, setReady] = useState(false);
  const [failed, setFailed] = useState(false);
  const attach = useCallback((frame: RemoteFrame | null) => {
    if (!frame) return;
    frame.workbench = session;
    frame.src = "./remote.html";
  }, [session]);

  useLayoutEffect(() => { session.update(props); }, [session, props]);
  useLayoutEffect(() => {
    const root = document.getElementById("root")!;
    const previous = root.inert;
    root.inert = true;
    const events = listen<RemoteWorkspaceEvent>("cloud-remote-event", event => session.receive(event.payload));
    return () => {
      session.dispose();
      root.inert = previous;
      void events.then(unlisten => unlisten()).catch(() => {});
    };
  }, [session]);

  useLayoutEffect(() => {
    if (ready) return;
    const timeout = window.setTimeout(() => setFailed(true), 15000);
    return () => window.clearTimeout(timeout);
  }, [ready]);

  const name = deviceDisplayName(props.device);
  return createPortal(
    <div className="kl-remote-host">
      <iframe
        className="kl-remote-workspace"
        title={tr("「{name}」的工作台", "Workspace on {name}", { name })}
        ref={attach}
        onLoad={event => {
          const frame = event.currentTarget;
          if (frame.contentDocument?.documentElement.dataset.connected === "true") {
            setReady(true);
            frame.focus();
          }
        }}
        onError={() => setFailed(true)}
      />
      {!ready && (
        <div className="kl-remote-start">
          {failed
            ? <span role="alert">{tr("未能打开「{name}」的工作台。", "Could not open the workspace on {name}.", { name })}</span>
            : <WorkspaceLoading label={tr("正在打开「{name}」", "Opening {name}", { name })} />}
          <button type="button" onClick={props.onClose}>{tr("返回本机", "Back to this computer")}</button>
        </div>
      )}
    </div>,
    document.body,
  );
}
