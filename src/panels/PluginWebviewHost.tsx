import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { memo, useEffect, useRef, useState, type Ref } from "react";
import type { PluginRuntimeEvent, WorkspaceContextSnapshot } from "../../packages/agent/plugins/types.ts";
import { toolPartnerDraftRoute } from "../shared/tool-return";
import type { ToolContextCapture } from "../shared/tool-view-context";
import { toolExportError } from "../shared/tool-export.ts";
import { copyTextToClipboard } from "../shared/clipboard-text";
import { getLocale, subscribeLocale, tr as trCurrent, useI18n } from "../shared/i18n";
import { dispatchComposerTextInsert } from "../shared/review-queue";
import { getActiveThemeBridgePayload, subscribeThemeRuntime } from "../shared/theme-runtime";
import { SandboxedHtmlFrame } from "./SandboxedHtmlFrame";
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
  captureContextRef?: Ref<ToolContextCapture>;
  pluginSlug: string;
  panelId: string;
  title: string;
  context: WorkspaceContextSnapshot;
  visible?: boolean;
  className?: string;
  onOpenBrowserUrl?: (url: string, title?: string) => void;
  onCloseDrawer?: () => void;
  onOpenPanel?: (pluginSlug: string, panelId: string) => void;
  onBindMatterWorkspace?: (workspacePath: string | null) => Promise<unknown>;
  onRefreshWorkspace?: () => void;
}

export const PluginWebviewHost = memo(function PluginWebviewHost({
  captureContextRef,
  pluginSlug,
  panelId,
  title,
  context,
  visible = true,
  className,
  onOpenBrowserUrl,
  onCloseDrawer,
  onOpenPanel,
  onBindMatterWorkspace,
  onRefreshWorkspace,
}: PluginWebviewHostProps) {
  const { tr } = useI18n();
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

  // Push reactive WorkspaceContext + live theme + live locale updates into the live iframe
  useEffect(() => {
    const syncContext = () => {
      if (!readyRef.current) return;
      const themeBridge = getActiveThemeBridgePayload();
      postToFrame({
        type: "context_update",
        context: {
          ...contextRef.current,
          locale: getLocale(),
          appearance: contextRef.current.appearance ?? themeBridge.appearance ?? detectAppearance(),
          themeId: themeBridge.themeId,
          themeCssVars: themeBridge.cssVars,
        },
      });
    };
    syncContext();
    const unsubTheme = subscribeThemeRuntime(syncContext);
    const unsubLocale = subscribeLocale(syncContext);
    return () => {
      unsubTheme();
      unsubLocale();
    };
  }, [context]);

  // Notify iframe whenever visibility toggles to visible (so kept-alive panels like xterm re-fit & focus)
  useEffect(() => {
    if (!visible || !readyRef.current) return;
    postToFrame({ type: "panel_shown" });
  }, [visible]);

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
            locale: getLocale(),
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

      if (msg.type === "host_request" && typeof msg.id === "number" && typeof msg.action === "string") {
        const reqId = msg.id;
        if (msg.action === "bind_matter_workspace") {
          const nextPath = msg.workspacePath === null || msg.workspacePath === undefined
            ? null
            : String(msg.workspacePath);
          const runner = onBindMatterWorkspace
            ? onBindMatterWorkspace(nextPath)
            : (contextRef.current.matterId || contextRef.current.rootTaskId || contextRef.current.taskId
              ? workspaceRpc("matter_set_workspace_path", {
                  taskId: contextRef.current.matterId || contextRef.current.rootTaskId || contextRef.current.taskId,
                  workspacePath: nextPath,
                })
              : Promise.reject(new Error(tr("当前页面未关联具体事项，无法绑定工作区。", "No active matter to bind a workspace."))));
          void runner
            .then((result) => {
              onRefreshWorkspace?.();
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
        postToFrame({ type: "rpc_response", id: reqId, error: `Unsupported host request: ${msg.action}` });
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
        } else if (msg.action === "open_panel" && typeof msg.targetPanelId === "string" && msg.targetPanelId.trim()) {
          const targetSlug = typeof msg.targetSlug === "string" && msg.targetSlug.trim()
            ? msg.targetSlug.trim()
            : pluginSlug;
          onOpenPanel?.(targetSlug, msg.targetPanelId.trim());
        } else if (msg.action === "reveal_path" && typeof msg.path === "string" && msg.path.trim()) {
          const targetPath = msg.path.trim();
          if (isTauri()) {
            void invoke("agent_open_org_dir", { path: targetPath }).catch(() => {
              void invoke("quick_open_local_path", { path: targetPath, reveal: false }).catch(() => {});
            });
          }
        } else if (msg.action === "refresh_workspace") {
          onRefreshWorkspace?.();
        }
      }
    };

    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [pluginSlug, panelId, onOpenBrowserUrl, onCloseDrawer, onOpenPanel, onBindMatterWorkspace, onRefreshWorkspace, tr]);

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
    return (
      <div className="kl-plugin-webview-state" role="alert">
        {tr("加载插件面板失败：{error}", "Failed to load plugin panel: {error}", { error })}
      </div>
    );
  }
  if (!html) {
    return (
      <div className="kl-plugin-webview-state" aria-busy="true">
        {tr("正在连接「{title}」…", "Connecting to “{title}”…", { title })}
      </div>
    );
  }

  return (
    <SandboxedHtmlFrame
      iframeRef={iframeRef}
      captureContextRef={captureContextRef}
      mode="interactive"
      className={`kl-plugin-webview-frame${className ? ` ${className}` : ""}`}
      html={html}
      title={title}
    />
  );
});

export interface PluginMicroToolWebviewHostProps {
  toolId: string;
  pluginSlug?: string;
  toolSlug?: string;
  title?: string;
  initialInput?: Record<string, unknown>;
  className?: string;
  captureContextRef?: Ref<ToolContextCapture>;
  returnScope?: string;
  returnOrgId?: string;
  placement?: "tool" | "task";
  onToast?: (text: string, tone?: "ok" | "info" | "warn" | "error") => void;
  onOpenTool?: (toolId: string, initialInput?: Record<string, unknown>, pinned?: boolean) => void;
  onOpenLink?: (url: string) => void;
}

export const PluginMicroToolWebviewHost = memo(function PluginMicroToolWebviewHost({
  toolId,
  pluginSlug: explicitPluginSlug,
  toolSlug: explicitToolSlug,
  title,
  initialInput,
  className,
  captureContextRef,
  returnScope,
  returnOrgId,
  placement,
  onToast,
  onOpenTool,
  onOpenLink,
}: PluginMicroToolWebviewHostProps) {
  const { tr } = useI18n();
  const [loaded, setLoaded] = useState<{ html: string; title: string; pluginSlug: string; toolSlug: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const readyRef = useRef(false);
  const initialInputRef = useRef(initialInput);
  initialInputRef.current = initialInput;
  const onToastRef = useRef(onToast);
  onToastRef.current = onToast;
  const onOpenToolRef = useRef(onOpenTool);
  onOpenToolRef.current = onOpenTool;
  const onOpenLinkRef = useRef(onOpenLink);
  onOpenLinkRef.current = onOpenLink;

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
    setLoaded(null);
    readyRef.current = false;
    void workspaceRpc<{ html: string; title: string; pluginSlug: string; toolSlug: string }>("plugin_micro_tool_html", {
      ...(explicitPluginSlug && explicitToolSlug
        ? { pluginSlug: explicitPluginSlug, toolSlug: explicitToolSlug }
        : { toolId }),
    })
      .then((res) => {
        if (!cancelled) setLoaded(res);
      })
      .catch((err) => {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      });
    return () => {
      cancelled = true;
    };
  }, [explicitPluginSlug, explicitToolSlug, toolId]);

  useEffect(() => {
    const syncContext = () => {
      if (!readyRef.current) return;
      const themeBridge = getActiveThemeBridgePayload();
      postToFrame({
        type: "context_update",
        context: {
          locale: getLocale(),
          appearance: themeBridge.appearance ?? detectAppearance(),
          themeId: themeBridge.themeId,
          themeCssVars: themeBridge.cssVars,
        },
      });
    };
    syncContext();
    const unsubTheme = subscribeThemeRuntime(syncContext);
    const unsubLocale = subscribeLocale(syncContext);
    return () => {
      unsubTheme();
      unsubLocale();
    };
  }, []);

  const inputSig = JSON.stringify(initialInput ?? {});
  useEffect(() => {
    if (!readyRef.current) return;
    postToFrame({ type: "initial_input", input: initialInputRef.current ?? {} });
  }, [inputSig]);

  useEffect(() => {
    if (!loaded) return;
    const expectedPanelId = `microtool:${loaded.toolSlug}`;
    const onMessage = (event: MessageEvent) => {
      if (event.source !== iframeRef.current?.contentWindow) return;
      const msg = event.data;
      if (!msg || typeof msg !== "object" || msg.__keylinePluginBridge !== 1) return;
      if (msg.pluginSlug !== loaded.pluginSlug || msg.panelId !== expectedPanelId) return;

      if (msg.type === "ready") {
        readyRef.current = true;
        const themeBridge = getActiveThemeBridgePayload();
        postToFrame({
          type: "context_update",
          context: {
            locale: getLocale(),
            appearance: themeBridge.appearance ?? detectAppearance(),
            themeId: themeBridge.themeId,
            themeCssVars: themeBridge.cssVars,
          },
        });
        postToFrame({
          type: "initial_input",
          input: initialInputRef.current ?? {},
        });
        return;
      }

      if (msg.type === "rpc_request" && typeof msg.id === "number" && typeof msg.method === "string") {
        const reqId = msg.id;
        void workspaceRpc("plugin_rpc", {
          pluginSlug: loaded.pluginSlug,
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
        if (msg.action === "save_file" || msg.action === "copy_image") {
          const problem = toolExportError(msg.action, msg);
          if (problem) {
            onToastRef.current?.(problem, "error");
            return;
          }
        }
        if (msg.action === "copy_text" && typeof msg.text === "string") {
          void copyTextToClipboard(msg.text).then(() => {
            onToastRef.current?.(trCurrent("已复制到剪贴板", "Copied to clipboard"), "ok");
          });
        } else if (msg.action === "copy_image" && typeof msg.base64 === "string" && msg.base64) {
          if (isTauri()) {
            void invoke("copy_image_base64", { base64: msg.base64 })
              .then(() => onToastRef.current?.(trCurrent("已复制图片到剪贴板", "Image copied to clipboard"), "ok"))
              .catch((err) => onToastRef.current?.(typeof err === "string" ? err : trCurrent("复制图片失败", "Failed to copy image"), "error"));
          }
        } else if (msg.action === "save_file" && typeof msg.filename === "string") {
          if (isTauri()) {
            void invoke<boolean>("tool_save_file", {
              suggestedName: msg.filename,
              text: typeof msg.text === "string" ? msg.text : null,
              base64: typeof msg.base64 === "string" ? msg.base64 : null,
            })
              .then((saved) => {
                if (saved) onToastRef.current?.(trCurrent("已保存 {filename}", "Saved {filename}", { filename: msg.filename }), "ok");
              })
              .catch((err) => onToastRef.current?.(typeof err === "string" ? err : trCurrent("保存文件失败", "Failed to save file"), "error"));
          } else {
            try {
              const bytes = typeof msg.base64 === "string"
                ? Uint8Array.from(atob(msg.base64), (c) => c.charCodeAt(0))
                : new TextEncoder().encode(typeof msg.text === "string" ? msg.text : "");
              const blob = new Blob([bytes]);
              const url = URL.createObjectURL(blob);
              const a = document.createElement("a");
              a.href = url;
              a.download = msg.filename;
              a.click();
              window.setTimeout(() => URL.revokeObjectURL(url), 1000);
            } catch {
              onToastRef.current?.(trCurrent("文件内容无效，无法保存。", "Invalid file content. Cannot save the file."), "error");
            }
          }
        } else if (msg.action === "toast" && typeof msg.text === "string") {
          const tone = msg.tone === "ok" || msg.tone === "warn" || msg.tone === "error" ? msg.tone : "info";
          onToastRef.current?.(msg.text, tone);
        } else if (msg.action === "open_tool" && typeof msg.toolId === "string" && msg.toolId.trim()) {
          onOpenToolRef.current?.(
            msg.toolId.trim(),
            msg.initialInput && typeof msg.initialInput === "object" ? msg.initialInput as Record<string, unknown> : undefined,
            Boolean(msg.pinned),
          );
        } else if (msg.action === "open_browser_url" && typeof msg.url === "string" && msg.url.trim()) {
          onOpenLinkRef.current?.(msg.url.trim());
        } else if (msg.action === "insert_composer_text" && typeof msg.text === "string" && msg.text.trim()) {
          dispatchComposerTextInsert(msg.text);
        } else if (msg.action === "send_to_partner" && isTauri()) {
          const route = toolPartnerDraftRoute(returnScope, returnOrgId, placement);
          const attachments = typeof msg.imageBase64 === "string" && msg.imageBase64
            ? [{
                id: crypto.randomUUID(),
                name: typeof msg.imageName === "string" && msg.imageName ? msg.imageName : "tool-image.png",
                type: "image/png",
                base64: msg.imageBase64,
              }]
            : undefined;
          void invoke("agent_workspace_open", {
            target: {
              toolHandoffId: crypto.randomUUID(),
              ...route,
              draftText: typeof msg.text === "string" ? msg.text : "",
              ...(attachments ? { attachments } : {}),
            },
          })
            .catch(() => onToastRef.current?.(route.channelId
              ? trCurrent("无法打开伙伴对话草稿", "Unable to open partner chat draft")
              : trCurrent("无法打开任务草稿", "Unable to open task draft"), "error"));
        }
      }
    };

    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [loaded, returnScope, returnOrgId, placement]);

  if (error) {
    return (
      <div className="kl-plugin-webview-state" role="alert">
        {tr("加载插件小工具失败：{error}", "Failed to load plugin tool: {error}", { error })}
      </div>
    );
  }
  if (!loaded) {
    return (
      <div className="kl-plugin-webview-state" aria-busy="true">
        {tr("正在加载「{title}」…", "Loading “{title}”…", { title: title || toolId })}
      </div>
    );
  }

  return (
    <SandboxedHtmlFrame
      iframeRef={iframeRef}
      captureContextRef={captureContextRef}
      mode="interactive"
      className={`kl-plugin-webview-frame${className ? ` ${className}` : ""}`}
      html={loaded.html}
      title={loaded.title || title || toolId}
    />
  );
});
