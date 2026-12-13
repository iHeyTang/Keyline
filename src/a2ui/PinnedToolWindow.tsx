import { invoke } from "@tauri-apps/api/core";
import { useEffect, useState } from "react";
import { Button, Tooltip } from "../../packages/ui/index.js";
import { ToolPanelHost } from "./ToolPanelHost";
import "./a2ui.css";

export const PINNED_TOOL_PREFIX = "pinned-tool-";

interface PinnedToolBoot {
  toolId: string;
  title?: string;
  initialInput?: Record<string, unknown>;
  projectId?: string;
  alwaysOnTop?: boolean;
}

const IS_MACOS = typeof navigator !== "undefined" && navigator.platform.startsWith("Mac");

export function PinnedToolWindow() {
  const [boot, setBoot] = useState<PinnedToolBoot | null>(null);
  const [error, setError] = useState("");
  const [alwaysOnTop, setAlwaysOnTop] = useState(false);

  useEffect(() => {
    let active = true;
    void invoke<PinnedToolBoot>("take_pinned_tool")
      .then((payload) => {
        if (!active) return;
        setBoot(payload);
        setAlwaysOnTop(Boolean(payload.alwaysOnTop));
      })
      .catch((err) => {
        if (active) setError(typeof err === "string" ? err : "无法加载工具窗口。");
      });
    return () => { active = false; };
  }, []);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "w") {
        event.preventDefault();
        void invoke("close_pinned_tool").catch(() => {});
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const toggleAlwaysOnTop = async () => {
    const next = !alwaysOnTop;
    try {
      await invoke("set_pinned_always_on_top", { enabled: next });
      setAlwaysOnTop(next);
    } catch {
      // ignore
    }
  };

  return (
    <div className="pinned-tool-shell" data-macos={IS_MACOS ? "true" : undefined}>
      <header className="pinned-tool-header" data-tauri-drag-region>
        <div className="pinned-tool-title-group" data-tauri-drag-region>
          <span className="pinned-tool-title" data-tauri-drag-region>
            {boot?.title || "Keyline 工具"}
          </span>
        </div>
        <div className="pinned-tool-actions">
          <Tooltip
            content={alwaysOnTop ? "取消窗口置顶" : "保持窗口始终置顶"}
            delay="slow"
            renderAnchor={(props) => (
              <Button
                {...props}
                variant={alwaysOnTop ? "filled" : "glass"}
                size="small"
                aria-pressed={alwaysOnTop}
                onClick={() => { void toggleAlwaysOnTop(); }}
              >
                {alwaysOnTop ? "已置顶" : "置顶"}
              </Button>
            )}
          />
        </div>
      </header>
      <main className="pinned-tool-body">
        {error ? (
          <div className="a2ui-empty">
            <div className="a2ui-empty-title">无法加载独立工具窗口</div>
            <div className="a2ui-empty-desc">{error}</div>
          </div>
        ) : boot ? (
          <ToolPanelHost
            toolId={boot.toolId}
            title={boot.title}
            initialInput={boot.initialInput}
            projectId={boot.projectId}
          />
        ) : (
          <div className="a2ui-empty">
            <div className="a2ui-empty-desc">正在初始化工具…</div>
          </div>
        )}
      </main>
    </div>
  );
}
