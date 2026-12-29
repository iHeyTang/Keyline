import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "../../packages/ui/tokens.css";
import "../../packages/ui/disclosure.css";
import "../panels/agent-snippet.css";
import { NoticeProvider } from "../shared/FloatingNotice";
import { initI18nSync } from "../shared/i18n-sync";
import { initThemeRuntime, installFontScaleShortcuts } from "../shared/theme-runtime";
import { ShareViewerApp } from "./ShareViewerApp";

document.documentElement.dataset.window = "share-viewer";
document.documentElement.dataset.webShell = "true";
initI18nSync();
initThemeRuntime();
installFontScaleShortcuts();

const rootEl = document.getElementById("root")!;
createRoot(rootEl).render(
  <StrictMode>
    <NoticeProvider>
      <ShareViewerApp />
    </NoticeProvider>
  </StrictMode>,
);
