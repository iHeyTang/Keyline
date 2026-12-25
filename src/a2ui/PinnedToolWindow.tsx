import { invoke } from "@tauri-apps/api/core";
import { useEffect, useRef, useState } from "react";
import type { A2UISurfaceState } from "../../packages/agent/a2ui.ts";
import type { CloudSpaceSummary } from "../../packages/agent/space-client.ts";
import { Button, Tooltip } from "../../packages/ui/index.js";
import { ShareViewModal } from "../panels/ShareViewModal";
import { useI18n } from "../shared/i18n";
import { ToolPanelHost } from "./ToolPanelHost";
import "./a2ui.css";

export const PINNED_TOOL_PREFIX = "pinned-tool-";

interface PinnedToolBoot {
  toolId: string;
  title?: string;
  initialInput?: Record<string, unknown>;
  workBinding?: import("../shared/work-save.ts").WorkBinding;
  returnScope?: string;
  returnOrgId?: string;
  alwaysOnTop?: boolean;
}

const IS_MACOS = typeof navigator !== "undefined" && navigator.platform.startsWith("Mac");
const IS_WINDOWS = typeof navigator !== "undefined" && /^win/i.test(navigator.platform);

export function PinnedToolWindow() {
  const { tr } = useI18n();
  const [boot, setBoot] = useState<PinnedToolBoot | null>(null);
  const [error, setError] = useState("");
  const [hasGenericError, setHasGenericError] = useState(false);
  const [alwaysOnTop, setAlwaysOnTop] = useState(false);
  const liveSurfaceRef = useRef<A2UISurfaceState | null>(null);
  const [hasLiveSurface, setHasLiveSurface] = useState(false);
  const [shareOpen, setShareOpen] = useState(false);
  const [shareSignedIn, setShareSignedIn] = useState(false);
  const [shareTeams, setShareTeams] = useState<CloudSpaceSummary[]>([]);

  const handleOpenShare = async () => {
    if (!boot) return;
    setShareOpen(true);
    try {
      const status = await invoke<{ signedIn?: boolean }>("agent_workspace_rpc", {
        method: "cloud_status_get",
        args: {},
      });
      const signedIn = Boolean(status?.signedIn);
      setShareSignedIn(signedIn);
      if (signedIn) {
        const res = await invoke<{ spaces?: CloudSpaceSummary[] }>("agent_workspace_rpc", {
          method: "team_list",
          args: {},
        });
        setShareTeams(Array.isArray(res?.spaces) ? res.spaces : []);
      } else {
        setShareTeams([]);
      }
    } catch {
      setShareSignedIn(false);
      setShareTeams([]);
    }
  };

  useEffect(() => {
    let active = true;
    void invoke<PinnedToolBoot>("take_pinned_tool")
      .then((payload) => {
        if (!active) return;
        setBoot(payload);
        setAlwaysOnTop(Boolean(payload.alwaysOnTop));
      })
      .catch((err) => {
        if (!active) return;
        if (typeof err === "string") {
          setError(err);
        } else {
          setHasGenericError(true);
        }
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

  const errorMessage = error || (hasGenericError ? tr("无法加载工具窗口。", "Unable to load the tool window.") : "");

  const shareButton = boot ? (
    <Tooltip
      content={tr("将当前工具界面生成只读分享快照", "Share a read-only snapshot of this tool view")}
      delay="slow"
      renderAnchor={(props) => (
        <Button
          {...props}
          variant="glass"
          size="small"
          disabled={!hasLiveSurface}
          onClick={() => { void handleOpenShare(); }}
        >
          {tr("分享", "Share")}
        </Button>
      )}
    />
  ) : null;

  const pinButton = (
    <Tooltip
      content={alwaysOnTop ? tr("取消窗口置顶", "Unpin from top") : tr("保持窗口始终置顶", "Keep window always on top")}
      delay="slow"
      renderAnchor={(props) => (
        <Button
          {...props}
          variant={alwaysOnTop ? "filled" : "glass"}
          size="small"
          aria-pressed={alwaysOnTop}
          onClick={() => { void toggleAlwaysOnTop(); }}
        >
          {alwaysOnTop ? tr("已置顶", "Pinned") : tr("置顶", "Pin")}
        </Button>
      )}
    />
  );

  return (
    <div
      className="pinned-tool-shell"
      data-macos={IS_MACOS ? "true" : undefined}
      data-windows={IS_WINDOWS ? "true" : undefined}
    >
      {IS_WINDOWS ? (
        <div className="pinned-tool-win-bar">
          <div className="pinned-tool-actions">
            {shareButton}
            {pinButton}
          </div>
        </div>
      ) : (
        <header className="pinned-tool-header" data-tauri-drag-region>
          <div className="pinned-tool-title-group" data-tauri-drag-region>
            <span className="pinned-tool-title" data-tauri-drag-region>
              {boot?.title || tr("Keyline 工具", "Keyline Tool")}
            </span>
          </div>
          <div className="pinned-tool-actions">
            {shareButton}
            {pinButton}
          </div>
        </header>
      )}
      <main className="pinned-tool-body">
        {errorMessage ? (
          <div className="a2ui-empty">
            <div className="a2ui-empty-title">{tr("无法加载独立工具窗口", "Unable to load pinned tool window")}</div>
            <div className="a2ui-empty-desc">{errorMessage}</div>
          </div>
        ) : boot ? (
          <ToolPanelHost
            toolId={boot.toolId}
            title={boot.title}
            initialInput={boot.initialInput}
            workBinding={boot.workBinding}
            returnScope={boot.returnScope}
            returnOrgId={boot.returnOrgId}
            onSurfaceChange={(nextSurface) => {
              liveSurfaceRef.current = nextSurface;
              setHasLiveSurface(Boolean(nextSurface));
            }}
          />
        ) : (
          <div className="a2ui-empty">
            <div className="a2ui-empty-desc">{tr("正在打开工具…", "Opening tool…")}</div>
          </div>
        )}
      </main>
      {boot && (
        <ShareViewModal
          open={shareOpen}
          target={{
            kind: "tool_surface",
            toolId: boot.toolId,
            toolTitle: boot.title || boot.toolId,
            surface: liveSurfaceRef.current ?? undefined,
          }}
          teams={shareTeams}
          cloudSignedIn={shareSignedIn}
          onClose={() => setShareOpen(false)}
        />
      )}
    </div>
  );
}
