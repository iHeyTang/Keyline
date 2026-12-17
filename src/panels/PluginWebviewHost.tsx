import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { memo, useEffect, useRef, useState } from "react";
import type { PluginRuntimeEvent, WorkspaceContextSnapshot } from "../../packages/agent/plugins/types.ts";
import { copyTextToClipboard } from "../shared/clipboard-text";
import { dispatchComposerTextInsert } from "../shared/review-queue";
import { getActiveThemeBridgePayload, subscribeThemeRuntime } from "../shared/theme-runtime";
import "./plugin-surfaces.css";

function workspaceRpc<T>(method: string, args: Record<string, unknown> = {}) {
  return invoke<T>("agent_workspace_rpc", { method, args });
}

function detectAppearance(): "light" | "dark" {
  if (typeof document !== "undefined") {
    const attr = document.documentElement.getAttribute("data-theme")
      || document.documentElement.getAttribute("data-keyline-appearance");
    if (attr === "dark" || attr === "light") return attr;
  }
  if (typeof window !== "undefined" && window.matchMedia?.("(prefers-color-scheme: dark)").matches) {
    return "dark";
  }
  return "light";
}

export interface PluginWebviewHostProps {
  pluginSlug: string;
  panelId: string;
  title: string;
  context: WorkspaceContextSnapshot;
  visible?: boolean;
  className?: string;
  onOpenBrowserUrl?: (url: string, title?: string) => void;
  onCloseDrawer?: () => void;
}

export const PluginWebviewHost = memo(function PluginWebviewHost({
  pluginSlug,
  panelId,
  title,
  context,
  visible = true,
  className,
  onOpenBrowserUrl,
  onCloseDrawer,
}: PluginWebviewHostProps) {
  const [html, setHtml] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const readyRef = useRef(false);
  const contextRef = useRef(context);
  contextRef.current = context;

  const postToFrame = (payload: Record<string, unknown>) => {
    const win = iframeRef.current?.contentWindow;
    if (!win) return;
    try {
      win.postMessage({ __keylinePluginHost: 1, ...payload }, "*");
    } catch { /* ignore detached iframe */ }
  };

  useEffect(() => {
    let cancelled = false;
    setError(null);
    setHtml(null);
    readyRef.current = false;
    void workspaceRpc<{ html: string; title: string }>("plugin_panel_html", {
      pluginSlug,
      panelId,
    })
      .then((res) => {
        if (!cancelled) setHtml(res.html);
      })
      .catch((err) => {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      });
    return () => {
      cancelled = true;
    };
  }, [pluginSlug, panelId]);

  // Push reactive WorkspaceContext + live theme updates into the live iframe
  useEffect(() => {
    const syncContext = () => {
      if (!readyRef.current) return;
      const themeBridge = getActiveThemeBridgePayload();
      postToFrame({
        type: "context_update",
        context: {
          ...contextRef.current,
          appearance: contextRef.current.appearance ?? themeBridge.appearance ?? detectAppearance(),
          themeId: themeBridge.themeId,
          themeCssVars: themeBridge.cssVars,
        },
      });
    };
    syncContext();
    return subscribeThemeRuntime(syncContext);
  }, [context]);

  // Notify iframe whenever visibility toggles to visible (so kept-alive panels like xterm re-fit & focus)
  useEffect(() => {
    if (!visible || !readyRef.current) return;
    postToFrame({ type: "panel_shown" });
  }, [visible]);

  // Observe live Light / Dark appearance switches on documentElement & OS prefers-color-scheme
  useEffect(() => {
    if (typeof document === "undefined") return;
    const pushTheme = () => {
      if (!readyRef.current) return;
      postToFrame({
        type: "context_update",
        context: { ...contextRef.current, appearance: contextRef.current.appearance ?? detectAppearance() },
      });
    };
    const observer = new MutationObserver(pushTheme);
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-keyline-appearance", "data-theme"],
    });
    const mq = typeof window !== "undefined" ? window.matchMedia?.("(prefers-color-scheme: dark)") : null;
    mq?.addEventListener?.("change", pushTheme);
    return () => {
      observer.disconnect();
      mq?.removeEventListener?.("change", pushTheme);
    };
  }, []);

  // Handle postMessage RPC bridge & host actions from iframe
  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      if (event.source !== iframeRef.current?.contentWindow) return;
      const msg = event.data;
      if (!msg || typeof msg !== "object" || msg.__keylinePluginBridge !== 1) return;
      if (msg.pluginSlug !== pluginSlug || msg.panelId !== panelId) return;

      if (msg.type === "ready") {
        readyRef.current = true;
        const themeBridge = getActiveThemeBridgePayload();
        postToFrame({
          type: "context_update",
          context: {
            ...contextRef.current,
            appearance: contextRef.current.appearance ?? themeBridge.appearance ?? detectAppearance(),
            themeId: themeBridge.themeId,
            themeCssVars: themeBridge.cssVars,
          },
        });
        return;
      }

      if (msg.type === "rpc_request" && typeof msg.id === "number" && typeof msg.method === "string") {
        const reqId = msg.id;
        void workspaceRpc("plugin_rpc", {
          pluginSlug,
          rpcMethod: msg.method,
          params: (msg.params && typeof msg.params === "object") ? msg.params : {},
        })
          .then((result) => {
            postToFrame({ type: "rpc_response", id: reqId, result });
          })
          .catch((err) => {
            postToFrame({
              type: "rpc_response",
              id: reqId,
              error: err instanceof Error ? err.message : String(err),
            });
          });
        return;
      }

      if (msg.type === "host_action") {
        if (msg.action === "insert_composer_text" && typeof msg.text === "string" && msg.text.trim()) {
          dispatchComposerTextInsert(msg.text);
        } else if (msg.action === "open_browser_url" && typeof msg.url === "string" && msg.url.trim()) {
          onOpenBrowserUrl?.(msg.url, typeof msg.title === "string" ? msg.title : undefined);
        } else if (msg.action === "copy_text" && typeof msg.text === "string") {
          void copyTextToClipboard(msg.text);
        } else if (msg.action === "close_drawer") {
          onCloseDrawer?.();
        }
      }
    };

    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [pluginSlug, panelId, onOpenBrowserUrl, onCloseDrawer]);

  // Relay live Daemon `plugin-event` stream (e.g. PTY output chunks) into iframe
  useEffect(() => {
    let active = true;
    let unlisten: UnlistenFn | undefined;
    void listen<PluginRuntimeEvent>("plugin-event", ({ payload }) => {
      if (!active || !payload || payload.pluginSlug !== pluginSlug) return;
      postToFrame({
        type: "plugin_event",
        event: payload.event,
        payload: payload.payload,
      });
    }).then((fn) => {
      if (active) unlisten = fn;
      else fn();
    }).catch(() => {});

    return () => {
      active = false;
      unlisten?.();
    };
  }, [pluginSlug]);

  if (error) {
    return <div className="kl-plugin-webview-state" role="alert">加载插件面板失败：{error}</div>;
  }
  if (!html) {
    return <div className="kl-plugin-webview-state" aria-busy="true">正在连接「{title}」…</div>;
  }

  return (
    <iframe
      ref={iframeRef}
      className={`kl-plugin-webview-frame${className ? ` ${className}` : ""}`}
      sandbox="allow-scripts"
      referrerPolicy="no-referrer"
      srcDoc={html}
      title={title}
    />
  );
});
