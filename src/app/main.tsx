import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import type { HostRuntimeInfo } from "../../packages/agent/protocol";
import { syncProviderUis } from "../plugins/provider-sync";
import { lazy, Suspense } from "react";
import { createRoot } from "react-dom/client";
import "../shared/panel.css";
import "../../packages/ui/disclosure.css";
import "../../packages/ui/segmented-capsule.css";
import "../../packages/ui/menu.css";
import "../../packages/ui/tooltip.css";
import { LauncherFrame } from "./LauncherFrame";
import { StartupUpdateNotice } from "./StartupUpdateNotice";
import { WindowErrorBoundary } from "./WindowErrorBoundary";
import { NoticeProvider } from "../shared/FloatingNotice";
import { WorkspaceLoading } from "../shared/WorkspaceLoading";
import { initI18nSync } from "../shared/i18n-sync";
import { installImePinyinSpaceFix } from "../shared/ime-pinyin-spaces";
import { initThemeRuntime } from "../shared/theme-runtime";

const PINNED_TOOL_PREFIX = "pinned-tool-";
const PINNED_SHOT_PREFIX = "pinned-shot-";

const ContextPanel = lazy(() =>
  import("../panels/ContextPanel").then(({ ContextPanel }) => ({ default: ContextPanel })),
);
const Launcher = lazy(() =>
  import("../panels/Launcher").then(({ Launcher }) => ({ default: Launcher })),
);
const ScreenshotOverlay = lazy(() =>
  import("../panels/ScreenshotOverlay").then(({ ScreenshotOverlay }) => ({ default: ScreenshotOverlay })),
);
const Settings = lazy(async () => {
  const view = import("../settings/Settings").then(({ Settings }) => ({ default: Settings }));
  await syncProviderUis();
  return view;
});
const PinnedToolWindow = lazy(() =>
  import("../a2ui/PinnedToolWindow").then(({ PinnedToolWindow }) => ({ default: PinnedToolWindow })),
);
const PinnedScreenshotWindow = lazy(() =>
  import("../panels/PinnedScreenshotWindow").then(({ PinnedScreenshotWindow }) => ({ default: PinnedScreenshotWindow })),
);
const AgentWorkspaceWindow = lazy(async () => {
  const view = import("../panels/AgentWorkspaceWindow").then(({ AgentWorkspaceWindow }) => ({ default: AgentWorkspaceWindow }));
  await syncProviderUis();
  return view;
});
const DesktopPetWindow = lazy(() =>
  import("../panels/DesktopPetWindow").then(({ DesktopPetWindow }) => ({ default: DesktopPetWindow })),
);
const DynamicIslandWindow = lazy(() =>
  import("../panels/DynamicIslandWindow").then(({ DynamicIslandWindow }) => ({ default: DynamicIslandWindow })),
);

type PanelPhase = "opening" | "closing";

interface SystemColors {
  accent: string;
  selection: string;
  selectionText: string;
}

function luminance(hex: string) {
  const linear = (start: number) => {
    const channel = Number.parseInt(hex.slice(start, start + 2), 16) / 255;
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * linear(1) + 0.7152 * linear(3) + 0.0722 * linear(5);
}

function watchSystemColors(root: HTMLElement) {
  let latest = 0;
  let lastSig = "";
  const refresh = () => {
    const request = ++latest;
    void invoke<SystemColors | null>("system_colors").then((colors) => {
      if (!colors || request !== latest) return;
      const fill = luminance(colors.selection);
      const text = luminance(colors.selectionText);
      const contrast = (Math.max(fill, text) + 0.05) / (Math.min(fill, text) + 0.05);
      const fallbackText = fill > 0.179 ? "#000000" : "#ffffff";
      const selectionText = contrast >= 4.5 ? colors.selectionText : fallbackText;
      const selectionShade = luminance(selectionText) > fill ? "#000000" : "#ffffff";
      const sig = `${colors.accent}|${colors.selection}|${selectionText}|${selectionShade}`;
      if (sig === lastSig) return;
      lastSig = sig;

      root.style.setProperty("--desktop-accent", colors.accent);
      root.style.setProperty("--desktop-selection", colors.selection);
      root.style.setProperty("--desktop-selection-text", selectionText);
      root.style.setProperty("--desktop-selection-shade", selectionShade);
    }).catch(() => {});
  };
  void listen("system-colors-changed", refresh).then(refresh, refresh);
  window.addEventListener("focus", refresh);
  matchMedia("(prefers-color-scheme: dark)").addEventListener("change", refresh);
}

function watchPanelMotion(root: HTMLElement, label: "context" | "launcher") {
  const nativeFade = navigator.platform.startsWith("Mac");
  // On Windows, launcher and context are opaque native DWM-rounded windows;
  // fading or scaling #root inside an opaque HWND flashes the solid window backing.
  if (!nativeFade) return;
  const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");
  const expanded: Keyframe = { transform: "none" };
  const collapsed: Keyframe = {
    transform: label === "context" ? "scale(0.97)" : "translateY(5px) scale(0.976)",
  };
  let animation: Animation | undefined;

  const animate = (phase: PanelPhase) => {
    if (reducedMotion.matches) {
      animation?.cancel();
      return;
    }

    const opening = phase === "opening";
    let from = opening ? collapsed : expanded;
    if (animation?.playState === "running") {
      const current = getComputedStyle(root);
      from = { transform: current.transform };
    }
    animation?.cancel();
    animation = root.animate([from, opening ? expanded : collapsed], {
      duration: opening ? 170 : 100,
      easing: opening ? "cubic-bezier(0.2, 0.85, 0.3, 1)" : "cubic-bezier(0.4, 0, 0.65, 1)",
      fill: opening ? "backwards" : "both",
    });
  };

  void listen<PanelPhase>("panel-motion", (event) => animate(event.payload), { target: label })
    .then(() => {
      if (!animation && document.hasFocus()) animate("opening");
    })
    .catch(() => {});
}

const root = document.getElementById("root")!;
initI18nSync();
initThemeRuntime();
installImePinyinSpaceFix(document);
const label = isTauri() ? getCurrentWindow().label : "launcher";
const pinned = label.startsWith(PINNED_TOOL_PREFIX);
const pinnedShot = label.startsWith(PINNED_SHOT_PREFIX);
document.documentElement.dataset.window = pinned ? "pinned-tool" : pinnedShot ? "pinned-shot" : label;
if (label === "launcher" || pinned || pinnedShot || label === "agent-workspace") {
  const preventFileNavigation = (event: DragEvent) => {
    if (event.dataTransfer?.types.includes("Files")) event.preventDefault();
  };
  document.addEventListener("dragover", preventFileNavigation);
  document.addEventListener("drop", preventFileNavigation);
}
if (isTauri()) {
  if (/^win/i.test(navigator.platform)) document.documentElement.dataset.desktopPlatform = "windows";
  if (label === "launcher" || label === "context") {
    watchPanelMotion(root, label);
  }
  watchSystemColors(document.documentElement);
  void invoke<string>("desktop_material").then((material) => {
    document.documentElement.dataset.material = material;
  }).catch(() => {});
}
createRoot(root).render(
  <WindowErrorBoundary windowLabel={pinned ? "pinned-tool" : pinnedShot ? "pinned-shot" : label}>
    <NoticeProvider>
      {isTauri() && label === "agent-workspace" && <StartupUpdateNotice />}
      <Suspense fallback={label === "agent-workspace" ? <WorkspaceLoading /> : null}>
        {pinned ? <PinnedToolWindow /> : pinnedShot ? <PinnedScreenshotWindow /> : label === "context" ? <ContextPanel /> : label === "screenshot" ? <ScreenshotOverlay /> : label === "settings" ? <Settings /> :
          label === "agent-workspace" ? <AgentWorkspaceWindow /> :
          label === "desktop-pet" ? <DesktopPetWindow /> :
          label === "dynamic-island" ? <DynamicIslandWindow /> :
          isTauri() ? <LauncherFrame><Launcher /></LauncherFrame> : <Launcher />}
      </Suspense>
    </NoticeProvider>
  </WindowErrorBoundary>,
);
if (isTauri() && (label === "agent-workspace" || label === "launcher" || label === "settings")) {
  window.requestAnimationFrame(() => {
    void invoke<HostRuntimeInfo>("host_runtime_info")
      .then((info) => {
        if (info?.activeUiTrial && info.activeUiVersion) {
          return invoke("ota_mark_ui_healthy", { version: info.activeUiVersion });
        }
      })
      .catch(() => {});
  });
}
