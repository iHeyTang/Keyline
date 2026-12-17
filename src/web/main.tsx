import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "../shared/panel.css";
import "../../packages/ui/segmented-capsule.css";
import "../../packages/ui/menu.css";
import "../../packages/ui/tooltip.css";
import "./web-shell.css";
import { installImePinyinSpaceFix } from "../shared/ime-pinyin-spaces";
import { initThemeRuntime } from "../shared/theme-runtime";
import { cloudBridge } from "./cloud-bridge";
import { WebWorkbenchShell } from "./WebWorkbenchShell";

document.documentElement.dataset.window = "agent-workspace";
document.documentElement.dataset.webShell = "true";
initThemeRuntime();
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
