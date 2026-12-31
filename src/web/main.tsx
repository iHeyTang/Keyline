import { installWebRandomUuidPolyfill } from "./random-uuid";
installWebRandomUuidPolyfill();

import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "../../packages/ui/tokens.css";
import "../../packages/ui/disclosure.css";
import "./web-shell.css";
import { installImePinyinSpaceFix } from "../shared/ime-pinyin-spaces";
import { subscribeLocale, tr } from "../shared/i18n";
import { initI18nSync } from "../shared/i18n-sync";
import { initThemeRuntime } from "../shared/theme-runtime";
import { cloudBridge } from "./cloud-bridge";
import { WebWorkbenchShell } from "./WebWorkbenchShell";

document.documentElement.dataset.window = "agent-workspace";
document.documentElement.dataset.webShell = "true";
initI18nSync();
initThemeRuntime();
const syncWebTitle = () => {
  document.title = tr("Keyline · 官方云工作台", "Keyline · Cloud Workspace");
};
syncWebTitle();
subscribeLocale(syncWebTitle);
installImePinyinSpaceFix(document);

if ("serviceWorker" in navigator && window.location.protocol === "https:") {
  window.addEventListener("load", () => {
    void navigator.serviceWorker.register("/sw.js").catch(() => {});
  });
}

void cloudBridge.init();

const rootEl = document.getElementById("root")!;
createRoot(rootEl).render(
  <StrictMode>
    <WebWorkbenchShell />
  </StrictMode>,
);
