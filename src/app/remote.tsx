import { useEffect, useSyncExternalStore } from "react";
import { createRoot } from "react-dom/client";
import "../shared/panel.css";
import "../../packages/ui/disclosure.css";
import "../../packages/ui/segmented-capsule.css";
import "../../packages/ui/menu.css";
import "../../packages/ui/tooltip.css";
import { AgentWorkspaceWindow } from "../panels/AgentWorkspaceWindow";
import { ConversationPagesContext } from "../panels/conversation-pages";
import { selectWebDraftScope } from "../panels/draft-cache";
import type { RemoteFrame } from "../panels/remote-session";
import { deviceDisplayName } from "../shared/cloud-presentation";
import { NoticeProvider } from "../shared/FloatingNotice";
import { useI18n } from "../shared/i18n";
import { initI18nSync } from "../shared/i18n-sync";
import { installImePinyinSpaceFix } from "../shared/ime-pinyin-spaces";
import { initThemeRuntime, installFontScaleShortcuts } from "../shared/theme-runtime";
import { WindowErrorBoundary } from "./WindowErrorBoundary";

const session = (window.frameElement as RemoteFrame).workbench!;
selectWebDraftScope(...session.scope);
if (/^win/i.test(navigator.platform)) document.documentElement.dataset.desktopPlatform = "windows";
initI18nSync();
initThemeRuntime();
installFontScaleShortcuts();
installImePinyinSpaceFix(document);

function RemoteWorkspace() {
  const { tr } = useI18n();
  useSyncExternalStore(session.subscribe, session.getRevision);
  const { device } = session;

  useEffect(() => {
    // A desktop connection receives its own native events, not the web
    // client's workspace broadcasts. Only refresh the visible remote view.
    let timer: number;
    const schedule = () => {
      timer = window.setTimeout(() => {
        if (!document.hidden) session.refresh();
        schedule();
      }, session.refreshMs);
    };
    schedule();
    return () => window.clearTimeout(timer);
  }, []);

  const offline = !device.online;
  const notice = offline
    ? tr(
        "「{name}」离线 · 请在电脑上打开 Keyline 以实时连接，服务端不留存个人业务数据。",
        "{name} is offline · Open Keyline on your computer to connect live. No personal data is retained on the server.",
        { name: deviceDisplayName(device) },
      )
    : undefined;
  return (
    <ConversationPagesContext.Provider value={session}>
      <AgentWorkspaceWindow
        computerMenu={session.menu}
        initialTaskId={session.initialTaskId}
        workstationOffline={offline}
        workstationNotice={notice}
      />
    </ConversationPagesContext.Provider>
  );
}

createRoot(document.getElementById("root")!).render(
  <WindowErrorBoundary windowLabel="remote-workspace">
    <NoticeProvider><RemoteWorkspace /></NoticeProvider>
  </WindowErrorBoundary>,
);
document.documentElement.dataset.connected = "true";
