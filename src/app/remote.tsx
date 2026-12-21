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
import { initThemeRuntime } from "../shared/theme-runtime";
import { WindowErrorBoundary } from "./WindowErrorBoundary";

const session = (window.frameElement as RemoteFrame).workbench!;
selectWebDraftScope(...session.scope);
if (/^win/i.test(navigator.platform)) document.documentElement.dataset.desktopPlatform = "windows";
initI18nSync();
initThemeRuntime();
installImePinyinSpaceFix(document);

function RemoteWorkspace() {
  const { tr, formatDateTime } = useI18n();
  useSyncExternalStore(session.subscribe, session.getRevision);
  const { device, lastRecordAt } = session;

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
  const notice = offline ? [
    tr("「{name}」离线", "{name} is offline", { name: deviceDisplayName(device) }),
    lastRecordAt && tr("上次记录 {time}", "Saved {time}", { time: formatDateTime(lastRecordAt, { dateStyle: "short", timeStyle: "short" }) }),
    tr("新任务和消息等待这台电脑上线，审批和文件操作暂不可用。", "Tasks and messages wait for this computer. Approvals and files require it online."),
  ].filter(Boolean).join(" · ") : undefined;
  return (
    <ConversationPagesContext.Provider value={session}>
      <AgentWorkspaceWindow computerMenu={session.menu} workstationOffline={offline} workstationNotice={notice} />
    </ConversationPagesContext.Provider>
  );
}

createRoot(document.getElementById("root")!).render(
  <WindowErrorBoundary windowLabel="remote-workspace">
    <NoticeProvider><RemoteWorkspace /></NoticeProvider>
  </WindowErrorBoundary>,
);
document.documentElement.dataset.connected = "true";
