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
import { getBuiltinA2UIController } from "./builtin-controllers";
import { KeylineA2UIRenderer } from "./KeylineA2UIRenderer";

export interface ToolPanelHostProps {
  toolId: string;
  title?: string;
  initialInput?: Record<string, unknown>;
  /** Optional TaskProject ID injected into `tool_a2ui_init` for `project_bound` tools. */
  projectId?: string;
  /** Called when an A2UI tool requests opening another tool (cross-tool handoff). */
  onOpenTool?: (toolId: string, initialInput?: Record<string, unknown>, pinned?: boolean) => void;
  /** Called whenever the tool initializes / runs so parent lists can refresh usage counters. */
  onUsageChanged?: () => void;
}

export function ToolPanelHost({
  toolId,
  initialInput,
  projectId,
  onOpenTool,
  onUsageChanged,
}: ToolPanelHostProps) {
  const [surface, setSurface] = useState<A2UISurfaceState | null>(null);
  const [loading, setLoading] = useState(true);
  const [showLoadingHint, setShowLoadingHint] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [retryNonce, setRetryNonce] = useState(0);
  const [toast, setToast] = useState<{ tone: "ok" | "info" | "warn" | "error"; text: string } | null>(null);

  const sessionIdRef = useRef<string | null>(null);
  const surfaceRef = useRef<A2UISurfaceState | null>(null);
  surfaceRef.current = surface;
  const onOpenToolRef = useRef(onOpenTool);
  onOpenToolRef.current = onOpenTool;
  const onUsageChangedRef = useRef(onUsageChanged);
  onUsageChangedRef.current = onUsageChanged;
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const controller = getBuiltinA2UIController(toolId);

  const showToast = useCallback((text: string, tone: "ok" | "info" | "warn" | "error" = "ok") => {
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    setToast({ tone, text });
    toastTimerRef.current = setTimeout(() => setToast(null), 2200);
  }, []);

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
          showToast("已复制到剪贴板", "ok");
        } else if (eff.type === "copy_image") {
          await invoke("copy_image_base64", { base64: eff.base64 });
          showToast("已复制图片到剪贴板", "ok");
        } else if (eff.type === "save_file") {
          const saved = await invoke<boolean>("tool_save_file", {
            suggestedName: eff.filename,
            text: eff.text ?? null,
            base64: eff.base64 ?? null,
          });
          if (saved) showToast(`已保存 ${eff.filename}`, "ok");
        } else if (eff.type === "open_url") {
          await invoke("agent_open_link", { url: eff.url });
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
          showToast("已带入伙伴对话草稿", "ok");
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
        showToast(typeof err === "string" ? err : err instanceof Error ? err.message : "操作失败", "error");
      }
    }
  }, [projectId, showToast]);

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
    setLoading(true);
    setError("");
    setSurface(null);

    const parsedInput = JSON.parse(inputSignature) as Record<string, unknown>;

    const boot = async () => {
      try {
        if (controller) {
          const res = await controller.init(parsedInput);
          if (cancelled) return;
          applyResponse(res);
          if (isTauri()) {
            void invoke("agent_workspace_rpc", {
              method: "tool_record_human_run",
              args: { toolId },
            }).then(() => onUsageChangedRef.current?.()).catch(() => {});
          }
        } else {
          const res = await invoke<A2UIResponse>("agent_workspace_rpc", {
            method: "tool_a2ui_init",
            args: {
              toolId,
              input: parsedInput,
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
          onUsageChangedRef.current?.();
        }
      } catch (err) {
        if (!cancelled) {
          setError(typeof err === "string" ? err : err instanceof Error ? err.message : "加载微工具面板失败。");
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    };

    void boot();

    return () => {
      cancelled = true;
      const sid = sessionIdRef.current;
      sessionIdRef.current = null;
      if (sid && isTauri()) {
        void invoke("agent_workspace_rpc", {
          method: "tool_a2ui_close",
          args: { sessionId: sid },
        }).catch(() => {});
      }
    };
  }, [applyResponse, controller, inputSignature, projectId, retryNonce, toolId]);

  const handleUserAction = useCallback(async (action: A2UIUserAction) => {
    setBusy(true);
    try {
      if (controller) {
        const res = await controller.onAction(action);
        applyResponse(res);
      } else if (sessionIdRef.current) {
        const res = await invoke<A2UIResponse>("agent_workspace_rpc", {
          method: "tool_a2ui_action",
          args: { sessionId: sessionIdRef.current, action },
        });
        applyResponse(res);
      }
    } catch (err) {
      showToast(typeof err === "string" ? err : err instanceof Error ? err.message : "交互执行失败", "error");
    } finally {
      setBusy(false);
    }
  }, [applyResponse, controller, showToast]);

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
      <div className="a2ui-root">
        {showLoadingHint && (
          <div className="a2ui-empty">
            <div className="a2ui-empty-desc">正在启动 0-Token 微工具面板…</div>
          </div>
        )}
      </div>
    );
  }

  if (error && !surface) {
    return (
      <div className="a2ui-root">
        <div className="a2ui-empty">
          <div className="a2ui-empty-title">无法加载微工具</div>
          <div className="a2ui-empty-desc">{error}</div>
          <Button variant="capsule" size="small" onClick={() => setRetryNonce((n) => n + 1)}>重试</Button>
        </div>
      </div>
    );
  }

  return (
    <div className="a2ui-root">
      {surface && (
        <KeylineA2UIRenderer
          surface={surface}
          busy={busy}
          onDataChange={handleDataChange}
          onUserAction={(action) => { void handleUserAction(action); }}
        />
      )}
      {toast && (
        <div className="a2ui-toast" data-tone={toast.tone} role="status">
          {toast.text}
        </div>
      )}
    </div>
  );
}
