import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { lazy, Suspense } from "react";
import { createRoot } from "react-dom/client";
import "../shared/panel.css";
import "../../packages/ui/segmented-capsule.css";
import "../../packages/ui/menu.css";
import "../../packages/ui/tooltip.css";
import { ContextPanel } from "../panels/ContextPanel";
import { Launcher } from "../panels/Launcher";
import { ScreenshotOverlay } from "../panels/ScreenshotOverlay";
import { Settings } from "../settings/Settings";
import { LauncherFrame } from "./LauncherFrame";
import { WindowErrorBoundary } from "./WindowErrorBoundary";
import { PINNED_TOOL_PREFIX, PinnedToolWindow } from "../a2ui/PinnedToolWindow";
import { PINNED_SHOT_PREFIX, PinnedScreenshotWindow } from "../panels/PinnedScreenshotWindow";
import { installImePinyinSpaceFix } from "../shared/ime-pinyin-spaces";

const AgentWorkspaceWindow = lazy(() =>
  import("../panels/AgentWorkspaceWindow").then(({ AgentWorkspaceWindow }) => ({ default: AgentWorkspaceWindow })),
);
const DesktopPetWindow = lazy(() =>
  import("../panels/DesktopPetWindow").then(({ DesktopPetWindow }) => ({ default: DesktopPetWindow })),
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
  const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");
  const nativeFade = navigator.platform.startsWith("Mac");
  const expanded: Keyframe = { transform: "none", ...(nativeFade ? {} : { opacity: 1 }) };
  const collapsed: Keyframe = {
    transform: label === "context" ? "scale(0.97)" : "translateY(5px) scale(0.976)",
    ...(nativeFade ? {} : { opacity: 0 }),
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
      from = { transform: current.transform, ...(nativeFade ? {} : { opacity: current.opacity }) };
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
    {pinned ? <PinnedToolWindow /> : pinnedShot ? <PinnedScreenshotWindow /> : label === "context" ? <ContextPanel /> : label === "screenshot" ? <ScreenshotOverlay /> : label === "settings" ? <Settings /> :
      label === "agent-workspace" ? <Suspense fallback={null}><AgentWorkspaceWindow /></Suspense> :
      label === "desktop-pet" ? <Suspense fallback={null}><DesktopPetWindow /></Suspense> :
      isTauri() ? <LauncherFrame><Launcher /></LauncherFrame> : <Launcher />}
  </WindowErrorBoundary>,
);
