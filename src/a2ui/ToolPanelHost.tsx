import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  applyA2UIMessages,
  type A2UIEffect,
  type A2UIResponse,
  type A2UISurfaceState,
  type A2UIUserAction,
} from "../../packages/agent/a2ui.ts";
import { findBuiltinTool } from "../../packages/agent/builtin-tools.ts";
import { Button } from "../../packages/ui/index.js";
import { getSecretInputCopy } from "../shared/approval-presentation.ts";
import { tr as trCurrent, useI18n } from "../shared/i18n";
import { usePlatformCapabilities } from "../shared/platform-capabilities.ts";
import { getBuiltinA2UIController } from "./builtin-controllers";
import { A2UIErrorBoundary } from "./A2UIErrorBoundary";
import { KeylineA2UIRenderer } from "./KeylineA2UIRenderer";

export interface ToolPanelHostProps {
  toolId: string;
  title?: string;
  initialInput?: Record<string, unknown>;
  /** Optional TaskProject ID injected into `tool_a2ui_init` for `project_bound` tools. */
  projectId?: string;
  /** Rendering mode: full panel/pinned window (default) vs compact inline mini-window inside chat. */
  presentation?: "panel" | "inline";
  /** Called whenever the active A2UI surface changes (e.g. layout switches between compact and split). */
  onSurfaceChange?: (surface: A2UISurfaceState | null) => void;
  /** Called when an A2UI tool requests opening another tool (cross-tool handoff). */
  onOpenTool?: (toolId: string, initialInput?: Record<string, unknown>, pinned?: boolean) => void;
  /** Called when an A2UI tool opens an internal `keyline://` link or external URL. */
  onOpenLink?: (url: string) => void;
  /** Called whenever the tool initializes / runs so parent lists can refresh usage counters. */
  onUsageChanged?: () => void;
}

interface PendingToolSecretPrompt {
  key: string;
  label: string;
  title?: string;
  description?: string;
  placeholder?: string;
  afterAction: string;
}

export function ToolPanelHost({
  toolId,
  initialInput,
  projectId,
  presentation = "panel",
  onSurfaceChange,
  onOpenTool,
  onOpenLink,
  onUsageChanged,
}: ToolPanelHostProps) {
  const { tr } = useI18n();
  const [surface, setSurface] = useState<A2UISurfaceState | null>(null);
  const [loading, setLoading] = useState(true);
  const [showLoadingHint, setShowLoadingHint] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [retryNonce, setRetryNonce] = useState(0);
  const [toast, setToast] = useState<{ tone: "ok" | "info" | "warn" | "error"; text: string } | null>(null);
  const platformCaps = usePlatformCapabilities();
  const toolSecretCopy = getSecretInputCopy("tool_secret", platformCaps.platform);
  const [secretPrompt, setSecretPrompt] = useState<PendingToolSecretPrompt | null>(null);
  const [secretValue, setSecretValue] = useState("");
  const [secretRevealed, setSecretRevealed] = useState(false);
  const [secretSaving, setSecretSaving] = useState(false);
  const [secretError, setSecretError] = useState("");

  const sessionIdRef = useRef<string | null>(null);
  const surfaceRef = useRef<A2UISurfaceState | null>(null);
  surfaceRef.current = surface;
  const onOpenToolRef = useRef(onOpenTool);
  onOpenToolRef.current = onOpenTool;
  const onOpenLinkRef = useRef(onOpenLink);
  onOpenLinkRef.current = onOpenLink;
  const onUsageChangedRef = useRef(onUsageChanged);
  onUsageChangedRef.current = onUsageChanged;
  const onSurfaceChangeRef = useRef(onSurfaceChange);
  onSurfaceChangeRef.current = onSurfaceChange;
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const controller = getBuiltinA2UIController(toolId);

  useEffect(() => {
    onSurfaceChangeRef.current?.(surface);
  }, [surface]);

  const showToast = useCallback((text: string, tone: "ok" | "info" | "warn" | "error" = "ok") => {
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    setToast({ tone, text });
    toastTimerRef.current = setTimeout(() => setToast(null), 2200);
  }, []);

  const handleOpenUrl = useCallback(async (rawUrl: string) => {
    let url = typeof rawUrl === "string" ? rawUrl.trim() : "";
    if (!url) return;
    if (/^keyline:\/\//i.test(url)) {
      // Auto-inherit active projectId for keyline://task/new when tool didn't pass one explicitly.
      if (projectId && /^keyline:\/\/task\/new(?:\?|$)/i.test(url)) {
        const qIdx = url.indexOf("?");
        const params = new URLSearchParams(qIdx >= 0 ? url.slice(qIdx + 1) : "");
        if (!params.get("projectId") && !params.get("project")) {
          params.set("projectId", projectId);
          url = `keyline://task/new?${params.toString()}`;
        }
      }
      if (onOpenLinkRef.current) {
        onOpenLinkRef.current(url);
        return;
      }
      if (isTauri()) {
        await invoke("agent_workspace_open", {
          target: { internalUrl: url },
        });
      }
      return;
    }
    if (onOpenLinkRef.current) {
      onOpenLinkRef.current(url);
      return;
    }
    await invoke("agent_open_link", { url });
  }, [projectId]);

  const runEffects = useCallback(async (effects?: A2UIEffect[]) => {
    if (!effects?.length) return;
    for (const eff of effects) {
      try {
        if (eff.type === "toast") {
          showToast(eff.text, eff.tone ?? "info");
        } else if (eff.type === "copy_text") {
          try {
            await invoke("copy_text", { text: eff.text });
          } catch {
            await navigator.clipboard.writeText(eff.text);
          }
          showToast(trCurrent("已复制到剪贴板", "Copied to clipboard"), "ok");
        } else if (eff.type === "copy_image") {
          await invoke("copy_image_base64", { base64: eff.base64 });
          showToast(trCurrent("已复制图片到剪贴板", "Image copied to clipboard"), "ok");
        } else if (eff.type === "save_file") {
          const saved = await invoke<boolean>("tool_save_file", {
            suggestedName: eff.filename,
            text: eff.text ?? null,
            base64: eff.base64 ?? null,
          });
          if (saved) showToast(trCurrent("已保存 {filename}", "Saved {filename}", { filename: eff.filename }), "ok");
        } else if (eff.type === "open_url") {
          await handleOpenUrl(eff.url);
        } else if (eff.type === "open_new_task") {
          const params = new URLSearchParams();
          if (typeof eff.text === "string" && eff.text.trim()) {
            params.set("text", eff.text.trim().slice(0, 4_000));
          }
          const targetProjectId = (typeof eff.projectId === "string" && eff.projectId.trim())
            || projectId
            || "";
          if (targetProjectId) params.set("projectId", targetProjectId);
          if (typeof eff.agentId === "string" && eff.agentId.trim()) {
            params.set("agentId", eff.agentId.trim());
          }
          const qs = params.toString();
          await handleOpenUrl(qs ? `keyline://task/new?${qs}` : "keyline://task/new");
        } else if (eff.type === "send_to_partner") {
          const attachments = eff.imageBase64
            ? [{
                id: crypto.randomUUID(),
                name: eff.imageName || "clipboard.png",
                type: "image/png",
                base64: eff.imageBase64,
              }]
            : undefined;
          await invoke("agent_workspace_open", {
            target: {
              section: "chat",
              draftText: eff.text ?? "",
              ...(attachments ? { attachments } : {}),
            },
          });
          showToast(trCurrent("已带入伙伴对话草稿", "Added to Partner chat draft"), "ok");
        } else if (eff.type === "prompt_secret") {
          setSecretValue("");
          setSecretRevealed(false);
          setSecretError("");
          setSecretPrompt({
            key: eff.key,
            label: eff.label,
            ...(eff.title ? { title: eff.title } : {}),
            ...(eff.description ? { description: eff.description } : {}),
            ...(eff.placeholder ? { placeholder: eff.placeholder } : {}),
            afterAction: eff.afterAction?.trim() || "refresh",
          });
        } else if (eff.type === "open_tool") {
          if (onOpenToolRef.current) {
            onOpenToolRef.current(eff.toolId, eff.initialInput, eff.pinned);
          } else if (isTauri()) {
            const def = findBuiltinTool(eff.toolId);
            await invoke("open_pinned_tool", {
              launch: {
                toolId: eff.toolId,
                title: def?.title ?? eff.toolId,
                width: def?.defaultWindowSize.width ?? 880,
                height: def?.defaultWindowSize.height ?? 620,
                initialInput: eff.initialInput ?? {},
                ...(projectId ? { projectId } : {}),
              },
            });
          }
        }
      } catch (err) {
        showToast(typeof err === "string" ? err : err instanceof Error ? err.message : trCurrent("操作失败", "Action failed"), "error");
      }
    }
  }, [handleOpenUrl, projectId, showToast]);

  const applyResponse = useCallback((res: A2UIResponse) => {
    if (res.sessionId) sessionIdRef.current = res.sessionId;
    if (res.messages.length > 0) {
      setSurface((prev) => applyA2UIMessages(prev, res.messages));
    }
    void runEffects(res.effects);
  }, [runEffects]);

  // Serialize initialInput so memoized callers don't unnecessarily re-init
  const inputSignature = JSON.stringify(initialInput ?? {});

  useEffect(() => {
    let cancelled = false;
    let unlistenUpdates: (() => void) | null = null;
    const bufferedUpdates: Array<{ sessionId: string; update: A2UIResponse }> = [];
    setLoading(true);
    setError("");
    setSurface(null);

    const parsedInput = JSON.parse(inputSignature) as Record<string, unknown>;

    const boot = async () => {
      try {
        if (controller) {
          const res = await controller.init(parsedInput, { presentation });
          if (cancelled) return;
          applyResponse(res);
          if (isTauri() && presentation !== "inline") {
            void invoke("agent_workspace_rpc", {
              method: "tool_record_human_run",
              args: { toolId },
            }).then(() => onUsageChangedRef.current?.()).catch(() => {});
          }
        } else {
          if (isTauri()) {
            const unlisten = await listen<{ sessionId?: string; toolId?: string; update?: A2UIResponse }>(
              "a2ui-session-update",
              (event) => {
                if (cancelled) return;
                const payload = event.payload;
                if (!payload?.sessionId || !payload.update) return;
                const activeSid = sessionIdRef.current;
                if (!activeSid) {
                  if (!payload.toolId || payload.toolId === toolId) {
                    bufferedUpdates.push({ sessionId: payload.sessionId, update: payload.update });
                  }
                  return;
                }
                if (payload.sessionId === activeSid) {
                  applyResponse(payload.update);
                }
              },
            );
            if (cancelled) {
              unlisten();
              return;
            }
            unlistenUpdates = unlisten;
          }
          const res = await invoke<A2UIResponse>("agent_workspace_rpc", {
            method: "tool_a2ui_init",
            args: {
              toolId,
              input: parsedInput,
              presentation,
              ...(presentation === "inline" ? { silentUsage: true } : {}),
              ...(projectId ? { projectId } : {}),
            },
          });
          if (cancelled) {
            if (res.sessionId) {
              void invoke("agent_workspace_rpc", {
                method: "tool_a2ui_close",
                args: { sessionId: res.sessionId },
              }).catch(() => {});
            }
            return;
          }
          applyResponse(res);
          if (res.sessionId && bufferedUpdates.length > 0) {
            for (const item of bufferedUpdates) {
              if (item.sessionId === res.sessionId) {
                applyResponse(item.update);
              }
            }
          }
          bufferedUpdates.length = 0;
          if (presentation !== "inline") {
            onUsageChangedRef.current?.();
          }
        }
      } catch (err) {
        if (!cancelled) {
          setError(typeof err === "string" ? err : err instanceof Error ? err.message : trCurrent("加载小工具面板失败。", "Failed to load Micro-Tool panel."));
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    };

    void boot();

    return () => {
      cancelled = true;
      bufferedUpdates.length = 0;
      if (unlistenUpdates) {
        unlistenUpdates();
        unlistenUpdates = null;
      }
      const sid = sessionIdRef.current;
      sessionIdRef.current = null;
      if (sid && isTauri()) {
        void invoke("agent_workspace_rpc", {
          method: "tool_a2ui_close",
          args: { sessionId: sid },
        }).catch(() => {});
      }
    };
  }, [applyResponse, controller, inputSignature, presentation, projectId, retryNonce, toolId]);

  const handleUserAction = useCallback(async (action: A2UIUserAction) => {
    setBusy(true);
    try {
      if (controller) {
        const res = await controller.onAction(action, { presentation });
        applyResponse(res);
      } else if (sessionIdRef.current) {
        const res = await invoke<A2UIResponse>("agent_workspace_rpc", {
          method: "tool_a2ui_action",
          args: { sessionId: sessionIdRef.current, action },
        });
        applyResponse(res);
      }
    } catch (err) {
      const msg = typeof err === "string" ? err : err instanceof Error ? err.message : trCurrent("交互执行失败", "Action failed");
      if (!controller && /会话已过期|会话已关闭/.test(msg)) {
        sessionIdRef.current = null;
        showToast(trCurrent("工具会话已自动重连", "Tool session reconnected automatically"), "info");
        setRetryNonce((n) => n + 1);
      } else {
        showToast(msg, "error");
      }
    } finally {
      setBusy(false);
    }
  }, [applyResponse, controller, presentation, showToast]);

  // Auto-refresh open custom A2UI tool panel when its secret is updated via chat blind-input.
  useEffect(() => {
    if (controller) return;
    const onSecretUpdated = (event: Event) => {
      const detail = (event as CustomEvent<{ toolId?: string; toolSlug?: string; service?: string }>).detail;
      const matchesTool = Boolean(
        detail?.toolId === toolId
        || (detail?.toolSlug && (toolId === `tool:${detail.toolSlug}` || toolId === detail.toolSlug))
        || detail?.service,
      );
      if (!matchesTool || !surfaceRef.current || !sessionIdRef.current) return;
      void handleUserAction({
        surfaceId: surfaceRef.current.surfaceId,
        actionName: "refresh",
        sourceComponentId: "__host_secret__",
        context: { secretUpdated: true },
        dataModel: surfaceRef.current.dataModel,
      });
    };
    window.addEventListener("keyline:tool-secret-updated", onSecretUpdated);
    return () => window.removeEventListener("keyline:tool-secret-updated", onSecretUpdated);
  }, [controller, handleUserAction, toolId]);

  const handleSaveToolSecret = useCallback(async () => {
    if (!secretPrompt || secretSaving) return;
    const trimmed = secretValue.trim();
    if (!trimmed) {
      setSecretError(trCurrent("请填写「{label}」。", "Please enter \"{label}\".", { label: secretPrompt.label }));
      return;
    }
    setSecretSaving(true);
    setSecretError("");
    try {
      await invoke("agent_tool_secret_set", {
        toolId,
        projectId: projectId ?? null,
        key: secretPrompt.key,
        value: trimmed,
      });
      const doneKey = secretPrompt.key;
      const nextAction = secretPrompt.afterAction;
      // Clear plaintext from React state immediately after Rust writes to OS Keychain.
      setSecretValue("");
      setSecretRevealed(false);
      setSecretPrompt(null);
      showToast(toolSecretCopy.savedToastLabel, "ok");
      if (surfaceRef.current) {
        await handleUserAction({
          surfaceId: surfaceRef.current.surfaceId,
          actionName: nextAction,
          sourceComponentId: "__host_secret__",
          context: { secretKey: doneKey, configured: true },
          dataModel: surfaceRef.current.dataModel,
        });
      }
    } catch (err) {
      setSecretError(typeof err === "string" ? err : err instanceof Error ? err.message : toolSecretCopy.submitErrorFallback);
    } finally {
      setSecretSaving(false);
    }
  }, [handleUserAction, projectId, secretPrompt, secretSaving, secretValue, showToast, toolId, toolSecretCopy.savedToastLabel, toolSecretCopy.submitErrorFallback]);

  // Live refresh hook for host-backed tools like Clipboard History
  useEffect(() => {
    if (!controller?.refreshEvent || !isTauri()) return;
    let active = true;
    const triggerRefresh = () => {
      if (!active || !surfaceRef.current) return;
      void handleUserAction({
        surfaceId: surfaceRef.current.surfaceId,
        actionName: "refresh",
        sourceComponentId: "__host__",
        context: {},
        dataModel: surfaceRef.current.dataModel,
      });
    };
    const unlistenPromise = listen(controller.refreshEvent, triggerRefresh);
    window.addEventListener("focus", triggerRefresh);
    return () => {
      active = false;
      window.removeEventListener("focus", triggerRefresh);
      void unlistenPromise.then((unlisten) => unlisten()).catch(() => {});
    };
  }, [controller, handleUserAction]);

  useEffect(() => {
    if (!loading || surface) {
      setShowLoadingHint(false);
      return;
    }
    const timer = setTimeout(() => setShowLoadingHint(true), 120);
    return () => clearTimeout(timer);
  }, [loading, surface]);

  useEffect(() => {
    return () => {
      if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    };
  }, []);

  const handleDataChange = useCallback((nextDataModel: Record<string, unknown>) => {
    setSurface((prev) => (prev ? { ...prev, dataModel: nextDataModel } : prev));
  }, []);

  if (loading && !surface) {
    return (
      <div className="a2ui-root" data-presentation={presentation}>
        {showLoadingHint && (
          <div className="a2ui-empty">
            <div className="a2ui-empty-desc">{tr("正在打开工具…", "Opening tool…")}</div>
          </div>
        )}
      </div>
    );
  }

  if (error && !surface) {
    return (
      <div className="a2ui-root" data-presentation={presentation}>
        <div className="a2ui-empty">
          <div className="a2ui-empty-title">{tr("暂时无法打开工具", "Unable to open tool")}</div>
          <div className="a2ui-empty-desc">{error}</div>
          <Button variant="capsule" size="small" onClick={() => setRetryNonce((n) => n + 1)}>{tr("重试", "Retry")}</Button>
        </div>
      </div>
    );
  }

  return (
    <div className="a2ui-root" data-presentation={presentation}>
      {surface && (
        <A2UIErrorBoundary
          resetKey={surface}
          contextLabel={`ToolPanel:${toolId}`}
          fallback={(err, reset) => (
            <div className="a2ui-empty">
              <div className="a2ui-empty-title">{tr("工具界面暂时无法显示", "Unable to display tool interface")}</div>
              <div className="a2ui-empty-desc">{err.message || tr("工具返回的内容格式不太兼容，可以尝试重新加载。", "The tool returned an incompatible format. Try reloading.")}</div>
              <Button variant="capsule" size="small" onClick={() => { reset(); setRetryNonce((n) => n + 1); }}>{tr("重新加载", "Reload")}</Button>
            </div>
          )}
        >
          <KeylineA2UIRenderer
            surface={surface}
            busy={busy}
            onDataChange={handleDataChange}
            onOpenLink={(href) => {
              void handleOpenUrl(href).catch((err) => {
                showToast(typeof err === "string" ? err : err instanceof Error ? err.message : trCurrent("打开链接失败", "Failed to open link"), "error");
              });
            }}
            onUserAction={(action) => { void handleUserAction(action); }}
          />
        </A2UIErrorBoundary>
      )}
      {secretPrompt && (
        <div
          className="a2ui-secret-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label={secretPrompt.title || tr("配置工具密钥", "Configure Tool Secret")}
          onMouseDown={(e) => {
            if (e.target === e.currentTarget && !secretSaving) {
              setSecretValue("");
              setSecretRevealed(false);
              setSecretPrompt(null);
            }
          }}
        >
          <form
            className="a2ui-secret-sheet"
            autoComplete="off"
            onSubmit={(e) => {
              e.preventDefault();
              void handleSaveToolSecret();
            }}
          >
            <div className="a2ui-secret-header">
              <div className="a2ui-secret-title">{secretPrompt.title || tr("配置工具密钥", "Configure Tool Secret")}</div>
              <div className="a2ui-secret-badge">{tr("本机加密直存 · 仅此工具隔离读取", "Encrypted locally · Isolated to this tool")}</div>
            </div>
            {secretPrompt.description && (
              <p className="a2ui-secret-desc">{secretPrompt.description}</p>
            )}
            <label className="a2ui-secret-label" htmlFor={`a2ui-secret-${secretPrompt.key}`}>
              <span>{secretPrompt.label}</span>
              <span className="a2ui-secret-key">{secretPrompt.key}</span>
            </label>
            <div className="a2ui-secret-input-wrap">
              <input
                id={`a2ui-secret-${secretPrompt.key}`}
                type={secretRevealed ? "text" : "password"}
                className="a2ui-secret-input"
                value={secretValue}
                disabled={secretSaving}
                autoFocus
                autoComplete="new-password"
                autoCorrect="off"
                autoCapitalize="off"
                spellCheck={false}
                placeholder={secretPrompt.placeholder || tr("粘贴或输入 {label}…", "Paste or enter {label}…", { label: secretPrompt.label })}
                onChange={(e) => {
                  setSecretValue(e.target.value);
                  if (secretError) setSecretError("");
                }}
              />
              <button
                type="button"
                className="a2ui-secret-reveal"
                disabled={secretSaving}
                onClick={() => setSecretRevealed((v) => !v)}
              >
                {secretRevealed ? tr("隐藏", "Hide") : tr("显示", "Show")}
              </button>
            </div>
            {secretError && (
              <div className="a2ui-secret-error" role="alert">{secretError}</div>
            )}
            <div className="a2ui-secret-actions">
              <Button
                type="button"
                variant="glass"
                size="small"
                disabled={secretSaving}
                onClick={() => {
                  setSecretValue("");
                  setSecretRevealed(false);
                  setSecretPrompt(null);
                }}
              >
                {tr("取消", "Cancel")}
              </Button>
              <Button
                type="submit"
                variant="filled"
                size="small"
                disabled={secretSaving || !secretValue.trim()}
              >
                {secretSaving ? tr("写入中…", "Saving…") : tr("安全保存", "Save Securely")}
              </Button>
            </div>
          </form>
        </div>
      )}
      {toast && (
        <div className="a2ui-toast" data-tone={toast.tone} role="status">
          {toast.text}
        </div>
      )}
    </div>
  );
}
