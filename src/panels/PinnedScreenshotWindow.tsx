import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type WheelEvent as ReactWheelEvent,
} from "react";
import "./pinned-screenshot.css";
import { useI18n } from "../shared/i18n";
import { formatShortcutKey } from "../shared/platform-copy";

export const PINNED_SHOT_PREFIX = "pinned-shot-";

interface PinnedShotBoot {
  imageBase64: string;
  width?: number;
  height?: number;
  name?: string;
}

const OPACITY_STEPS = [1, 0.65, 0.35] as const;

export function PinnedScreenshotWindow() {
  const { tr } = useI18n();
  const [boot, setBoot] = useState<PinnedShotBoot | null>(null);
  const [error, setError] = useState("");
  const [loadErrorFallback, setLoadErrorFallback] = useState(false);
  const [alwaysOnTop, setAlwaysOnTop] = useState(true);
  const [opacityIdx, setOpacityIdx] = useState(0);
  const [scale, setScale] = useState(1);
  const [hudText, setHudText] = useState<string | null>(null);

  const baseSizeRef = useRef<{ w: number; h: number }>({ w: 360, h: 240 });
  const hudTimerRef = useRef<number | null>(null);

  const showHud = useCallback((message: string) => {
    setHudText(message);
    if (hudTimerRef.current !== null) {
      window.clearTimeout(hudTimerRef.current);
    }
    hudTimerRef.current = window.setTimeout(() => {
      setHudText(null);
      hudTimerRef.current = null;
    }, 1100);
  }, []);

  useEffect(() => {
    let active = true;
    void invoke<PinnedShotBoot>("take_pinned_tool")
      .then((payload) => {
        if (!active) return;
        const w = typeof payload.width === "number" && payload.width > 1 ? payload.width : window.innerWidth || 360;
        const h = typeof payload.height === "number" && payload.height > 1 ? payload.height : window.innerHeight || 240;
        baseSizeRef.current = { w, h };
        setBoot(payload);
      })
      .catch((err) => {
        if (!active) return;
        if (typeof err === "string") {
          setError(err);
        } else {
          setLoadErrorFallback(true);
        }
      });
    return () => {
      active = false;
      if (hudTimerRef.current !== null) {
        window.clearTimeout(hudTimerRef.current);
      }
    };
  }, []);

  const closeWindow = useCallback(() => {
    void invoke("close_pinned_tool").catch(() => {});
  }, []);

  const copyImage = useCallback(async () => {
    if (!boot?.imageBase64) return;
    try {
      await invoke("copy_image_base64", { base64: boot.imageBase64 });
      showHud(tr("已复制图片", "Image copied"));
    } catch {
      showHud(tr("复制失败", "Copy failed"));
    }
  }, [boot, showHud, tr]);

  const saveImage = useCallback(async () => {
    if (!boot?.imageBase64) return;
    try {
      const saved = await invoke<boolean>("tool_save_file", {
        suggestedName: boot.name || `keyline-pin-${Date.now()}.png`,
        base64: boot.imageBase64,
      });
      if (saved) showHud(tr("已保存 PNG", "Saved PNG"));
    } catch {
      showHud(tr("保存失败", "Save failed"));
    }
  }, [boot, showHud, tr]);

  const askPartner = useCallback(async () => {
    if (!boot?.imageBase64) return;
    try {
      await invoke("agent_workspace_open", {
        target: {
          section: "chat",
          draftText: tr("请查看这张屏幕贴图并协助我处理。", "Please review this pinned screenshot and help me with it."),
          sendImmediately: false,
          attachments: [
            {
              id: `pin-shot-${Date.now()}`,
              name: boot.name || `pinned-shot-${Date.now()}.png`,
              type: "image/png",
              base64: boot.imageBase64,
            },
          ],
        },
      });
    } catch {
      showHud(tr("打开对话失败", "Failed to open chat"));
    }
  }, [boot, showHud, tr]);

  const toggleAlwaysOnTop = useCallback(async () => {
    const next = !alwaysOnTop;
    try {
      await invoke("set_pinned_always_on_top", { enabled: next });
      setAlwaysOnTop(next);
      showHud(next ? tr("已恢复置顶", "Pinned on top") : tr("已取消置顶", "Unpinned from top"));
    } catch {
      // ignore
    }
  }, [alwaysOnTop, showHud, tr]);

  const cycleOpacity = useCallback(() => {
    setOpacityIdx((prev) => {
      const next = (prev + 1) % OPACITY_STEPS.length;
      const pct = Math.round(OPACITY_STEPS[next]! * 100);
      showHud(tr("透明度 {pct}%", "Opacity {pct}%", { pct }));
      return next;
    });
  }, [showHud, tr]);

  const applyZoom = useCallback((nextScale: number) => {
    const clamped = Math.max(0.35, Math.min(3.0, Math.round(nextScale * 20) / 20));
    setScale(clamped);
    const { w, h } = baseSizeRef.current;
    void invoke("resize_pinned_screenshot", {
      width: Math.round(w * clamped),
      height: Math.round(h * clamped),
    }).catch(() => {});
    showHud(`${Math.round(clamped * 100)}%`);
  }, [showHud]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const mod = event.metaKey || event.ctrlKey;
      if (event.key === "Escape" || (mod && event.key.toLowerCase() === "w")) {
        event.preventDefault();
        closeWindow();
        return;
      }
      if (mod && event.key.toLowerCase() === "c") {
        event.preventDefault();
        void copyImage();
        return;
      }
      if (mod && event.key.toLowerCase() === "s") {
        event.preventDefault();
        void saveImage();
        return;
      }
      if (!mod && event.key === "0") {
        event.preventDefault();
        applyZoom(1);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [applyZoom, closeWindow, copyImage, saveImage]);

  const handleWheel = useCallback((event: ReactWheelEvent<HTMLDivElement>) => {
    event.preventDefault();
    const delta = event.deltaY < 0 ? 0.1 : -0.1;
    applyZoom(scale + delta);
  }, [applyZoom, scale]);

  const handleMouseDown = useCallback((event: ReactMouseEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    if ((event.target as HTMLElement).closest(".pin-shot-toolbar")) return;
    void getCurrentWindow().startDragging().catch(() => {});
  }, []);

  const imageSrc = useMemo(() => {
    if (!boot?.imageBase64) return "";
    return boot.imageBase64.startsWith("data:")
      ? boot.imageBase64
      : `data:image/png;base64,${boot.imageBase64}`;
  }, [boot]);

  const currentOpacity = OPACITY_STEPS[opacityIdx]!;
  const displayError = error || (loadErrorFallback ? tr("无法加载屏幕贴图。", "Unable to load pinned screenshot.") : "");

  if (displayError) {
    return (
      <div className="pin-shot-root pin-shot-error" onMouseDown={handleMouseDown}>
        <span>{displayError}</span>
        <button type="button" className="pin-shot-close-fallback" onClick={closeWindow}>
          {tr("关闭", "Close")}
        </button>
      </div>
    );
  }

  return (
    <div
      className="pin-shot-root"
      onMouseDown={handleMouseDown}
      onDoubleClick={(event) => {
        if ((event.target as HTMLElement).closest(".pin-shot-toolbar")) return;
        closeWindow();
      }}
      onWheel={handleWheel}
    >
      {imageSrc && (
        <img
          src={imageSrc}
          alt={tr("屏幕贴图", "Pinned screenshot")}
          className="pin-shot-img"
          draggable={false}
          style={{ opacity: currentOpacity }}
        />
      )}

      <div className="pin-shot-frame" aria-hidden="true" />

      <div className="pin-shot-toolbar" role="toolbar" aria-label={tr("屏幕贴图操作", "Pinned screenshot actions")}>
        <button
          type="button"
          className="pin-shot-btn"
          data-active={opacityIdx !== 0 || undefined}
          title={tr("切换透明度（当前 {pct}%）", "Cycle opacity ({pct}%)", { pct: Math.round(currentOpacity * 100) })}
          aria-label={tr("切换透明度", "Cycle opacity")}
          onClick={cycleOpacity}
        >
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <circle cx="12" cy="12" r="9" />
            <path d="M12 3a9 9 0 0 1 0 18Z" fill="currentColor" />
          </svg>
        </button>

        <button
          type="button"
          className="pin-shot-btn"
          data-active={alwaysOnTop || undefined}
          title={alwaysOnTop ? tr("窗口置顶中（点击取消置顶）", "Always on top (click to unpin)") : tr("未置顶（点击置顶）", "Not pinned on top (click to pin)")}
          aria-label={alwaysOnTop ? tr("取消置顶", "Unpin from top") : tr("置顶显示", "Keep on top")}
          onClick={() => { void toggleAlwaysOnTop(); }}
        >
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M12 17v5" />
            <path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16h14v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1Z" />
          </svg>
        </button>

        <button
          type="button"
          className="pin-shot-btn"
          title={tr("复制图片 ({shortcut})", "Copy image ({shortcut})", { shortcut: formatShortcutKey("C") })}
          aria-label={tr("复制图片", "Copy image")}
          onClick={() => { void copyImage(); }}
        >
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <rect width="14" height="14" x="8" y="8" rx="2" />
            <path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2" />
          </svg>
        </button>

        <button
          type="button"
          className="pin-shot-btn"
          title={tr("发给伙伴深聊", "Send to Partner to discuss")}
          aria-label={tr("发给伙伴", "Send to Partner")}
          onClick={() => { void askPartner(); }}
        >
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
          </svg>
        </button>

        <button
          type="button"
          className="pin-shot-btn"
          title={tr("保存 PNG ({shortcut})", "Save PNG ({shortcut})", { shortcut: formatShortcutKey("S") })}
          aria-label={tr("保存 PNG", "Save PNG")}
          onClick={() => { void saveImage(); }}
        >
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
            <polyline points="7 10 12 15 17 10" />
            <line x1="12" x2="12" y1="15" y2="3" />
          </svg>
        </button>

        <span className="pin-shot-sep" aria-hidden="true" />

        <button
          type="button"
          className="pin-shot-btn"
          data-kind="close"
          title={tr("关闭贴图（双击或 Esc）", "Close screenshot (double-click or Esc)")}
          aria-label={tr("关闭贴图", "Close screenshot")}
          onClick={closeWindow}
        >
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round">
            <path d="M18 6 6 18" />
            <path d="m6 6 12 12" />
          </svg>
        </button>
      </div>

      {hudText && (
        <div className="pin-shot-hud" role="status">
          {hudText}
        </div>
      )}

      <div className="pin-shot-hint" aria-hidden="true">
        {tr("滚轮缩放 · 双击关闭", "Scroll to zoom · Double-click to close")}
      </div>
    </div>
  );
}
