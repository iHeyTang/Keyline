import { captureToolViewContext, type ToolContextCapture } from "../shared/tool-view-context";
import { extractTableMaterials } from "../shared/tool-table-import.ts";
import { WorkFilePicker, type PickRequest } from "./WorkFilePicker";
import { SaveWorkDialog, type WorkSaveRequest } from "./SaveWorkDialog";
import { checkedSaveFiles, type WorkBinding } from "../shared/work-save.ts";
import { materialDisplayNames } from "../shared/tool-materials.ts";
import { bytesToBase64 } from "../shared/tool-launcher.ts";
import { toolPartnerDraftRoute, toolReturnRoute } from "../shared/tool-return.ts";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { useCallback, useEffect, useImperativeHandle, useRef, useState, type Ref } from "react";
import {
  applyA2UIMessages,
  type A2UIEffect,
  type A2UIResponse,
  type A2UISurfaceState,
  type A2UIUserAction,
  type ConfirmEffect,
} from "../../packages/agent/a2ui.ts";
import { findBuiltinTool } from "../../packages/agent/builtin-tools.ts";
import { Button } from "../../packages/ui/index.js";
import { toolExportError } from "../shared/tool-export.ts";
import { getSecretInputCopy } from "../shared/approval-presentation.ts";
import { useNotice } from "../shared/FloatingNotice";
import { tr as trCurrent, useI18n } from "../shared/i18n";
import { usePlatformCapabilities } from "../shared/platform-capabilities.ts";
import { getBuiltinA2UIController } from "./builtin-controllers";
import { A2UIErrorBoundary } from "./A2UIErrorBoundary";
import { KeylineA2UIRenderer } from "./KeylineA2UIRenderer";
import { PluginMicroToolWebviewHost } from "../panels/PluginWebviewHost";

export interface ToolPanelHostProps {
  toolId: string;
  title?: string;
  uiKind?: "a2ui" | "schema" | "webview";
  pluginSlug?: string;
  pluginToolSlug?: string;
  initialInput?: Record<string, unknown>;
  workBinding?: WorkBinding;
  returnScope?: string;
  returnOrgId?: string;
  placement?: "tool" | "task";
  /** Rendering mode: full panel/pinned window (default) vs compact inline mini-window inside chat. */
  presentation?: "panel" | "inline";
  /** Called whenever the active A2UI surface changes (e.g. layout switches between compact and split). */
  onSurfaceChange?: (surface: A2UISurfaceState | null) => void;
  /** Captures the rendered view when the user starts or follows up on a task. */
  captureContextRef?: Ref<ToolContextCapture>;
  /** Called when an A2UI tool requests opening another tool (cross-tool handoff). */
  onOpenTool?: (toolId: string, initialInput?: Record<string, unknown>, pinned?: boolean) => void;
  /** Called when an A2UI tool opens an internal `keyline://` link or external URL. */
  onOpenLink?: (url: string) => void;
  /** Called whenever the tool initializes / runs so parent lists can refresh usage counters. */
  onUsageChanged?: () => void;
}

interface OriginalMaterial {
  name: string;
  mime: string;
  text?: string;
  base64?: string;
}

function isOriginalMaterial(value: unknown): value is OriginalMaterial {
  if (!value || typeof value !== "object") return false;
  const item = value as Partial<OriginalMaterial>;
  return typeof item.name === "string" && typeof item.mime === "string"
    && (typeof item.text === "string" || typeof item.base64 === "string");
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
  title,
  uiKind,
  pluginSlug,
  pluginToolSlug,
  initialInput,
  workBinding,
  returnScope,
  returnOrgId,
  placement,
  presentation = "panel",
  onSurfaceChange,
  captureContextRef,
  onOpenTool,
  onOpenLink,
  onUsageChanged,
}: ToolPanelHostProps) {
  const { tr } = useI18n();
  const [surface, setSurface] = useState<A2UISurfaceState | null>(null);
  const [webviewFallback, setWebviewFallback] = useState(false);
  const [loading, setLoading] = useState(true);
  const [showLoadingHint, setShowLoadingHint] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [retryNonce, setRetryNonce] = useState(0);
  const platformCaps = usePlatformCapabilities();
  const toolSecretCopy = getSecretInputCopy("tool_secret", platformCaps.platform);
  const [secretPrompt, setSecretPrompt] = useState<PendingToolSecretPrompt | null>(null);
  const [secretValue, setSecretValue] = useState("");
  const [secretRevealed, setSecretRevealed] = useState(false);
  const [secretSaving, setSecretSaving] = useState(false);
  const [secretError, setSecretError] = useState("");
  const [confirmPrompt, setConfirmPrompt] = useState<ConfirmEffect | null>(null);
  const [confirmBusy, setConfirmBusy] = useState(false);

  const [pickRequest, setPickRequest] = useState<PickRequest>();
  const [savingWork, setSavingWork] = useState<WorkSaveRequest | null>(null);
  const [savedBinding, setSavedBinding] = useState<WorkBinding>();
  const historyOrg = useRef<string | undefined>(undefined);
  // Files live only for this panel session. Extensions receive a random reference, never a file path.
  const drops = useRef(new Map<string, File>());
  const rememberDrop = useCallback((file: File) => {
    if (!historyOrg.current) return;
    const id = crypto.randomUUID();
    if (drops.current.size >= 64) drops.current.delete(drops.current.keys().next().value!);
    drops.current.set(id, file);
    return id;
  }, []);
  const materialsRef = useRef<OriginalMaterial[]>([]);
  materialsRef.current = Array.isArray(initialInput?.keylineMaterials)
    ? initialInput.keylineMaterials : [];
  const [forward, setForward] = useState<{
    effect: Extract<A2UIEffect, { type: "open_new_task" }>;
    materials: (OriginalMaterial & { label: string })[];
    selected: number[];
    includeQuestion?: boolean;
  } | null>(null);
  const [forwarding, setForwarding] = useState(false);

  const sessionIdRef = useRef<string | null>(null);
  const surfaceRef = useRef<A2UISurfaceState | null>(null);
  surfaceRef.current = surface;
  // Changing the sidebar target or transferring the panel must keep its RPC session alive.
  const returnTargetRef = useRef({ returnScope, placement });
  returnTargetRef.current = { returnScope, placement };
  const onOpenToolRef = useRef(onOpenTool);
  onOpenToolRef.current = onOpenTool;
  const onOpenLinkRef = useRef(onOpenLink);
  onOpenLinkRef.current = onOpenLink;
  const onUsageChangedRef = useRef(onUsageChanged);
  onUsageChangedRef.current = onUsageChanged;
  const onSurfaceChangeRef = useRef(onSurfaceChange);
  onSurfaceChangeRef.current = onSurfaceChange;
  const dispatchActionRef = useRef<((action: A2UIUserAction) => Promise<void>) | null>(null);
  const controller = getBuiltinA2UIController(toolId);
  const isPluginWebview = uiKind === "webview" || webviewFallback;
  const contextRoot = useRef<HTMLDivElement>(null);
  const pluginContext = useRef<ToolContextCapture>(null);
  useImperativeHandle(captureContextRef, () => async () => isPluginWebview
    ? await pluginContext.current?.() ?? {}
    : captureToolViewContext(contextRoot.current), [isPluginWebview]);

  useEffect(() => {
    onSurfaceChangeRef.current?.(surface);
  }, [surface]);

  const showNotice = useNotice();
  const showToast = useCallback((text: string, tone: "ok" | "info" | "warn" | "error" = "ok") => {
    showNotice(text, { tone: tone === "ok" ? "success" : tone });
  }, [showNotice]);

  const handleOpenUrl = useCallback(async (rawUrl: string) => {
    const url = typeof rawUrl === "string" ? rawUrl.trim() : "";
    if (!url) return;
    if (/^keyline:\/\//i.test(url)) {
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
  }, []);

  const runEffects = useCallback(async (effects?: A2UIEffect[]) => {
    if (!effects?.length) return;
    for (const eff of effects) {
      try {
        if (eff.type === "save_file" || eff.type === "copy_image") {
          const problem = toolExportError(eff.type, eff);
          if (problem) {
            showToast(problem, "error");
            return; // A later success toast must not conceal the failed export.
          }
        }
        if (eff.type === "toast") {
          showToast(trCurrent("小工具 · {text}", "Tool · {text}", { text: eff.text }), eff.tone ?? "info");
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
        } else if (eff.type === "pick_data_source") {
          const sessionId = sessionIdRef.current;
          if (!isTauri() || !sessionId) throw new Error(trCurrent("请在桌面版选择来源。", "Select a source on desktop."));
          const selected = await invoke<{ id: string; label: string; kind: string } | null>("tool_pick_data_source", {
            sessionId, toolId, kind: eff.kind,
          });
          if (selected && sessionIdRef.current === sessionId && surfaceRef.current) {
            await dispatchActionRef.current?.({
              surfaceId: surfaceRef.current.surfaceId,
              actionName: "source_picked", sourceComponentId: "__host_system__",
              context: selected, dataModel: surfaceRef.current.dataModel,
            });
          }
        } else if (eff.type === "configure_schedule") {
          if (!isTauri()) throw new Error(trCurrent("请在桌面版配置定时规则。", "Configure a schedule in the desktop app."));
          if (!eff.input || typeof eff.input !== "object" || Array.isArray(eff.input)
              || new TextEncoder().encode(JSON.stringify(eff.input)).byteLength > 32_000) {
            throw new Error(trCurrent("定时输入无效或过长，请使用快照。", "Invalid or oversized input. Use a snapshot."));
          }
          await invoke("agent_workspace_open", { target: {
            toolHandoffId: crypto.randomUUID(), returnOrgId,
            toolSchedule: { toolId, input: eff.input },
          } });
        } else if (eff.type === "save_work") {
          const orgId = historyOrg.current;
          if (!orgId) throw new Error(trCurrent("请在工作区中重新打开工具。","Reopen this tool in a workspace."));
          const files = checkedSaveFiles(eff, materialsRef.current, drops.current);
          setSavingWork(prev => prev ?? {requestId:crypto.randomUUID(),orgId,effect:eff,files});
        } else if (eff.type === "open_new_task") {
          if (Array.isArray(eff.materialIndices) && isTauri()) {
            const indices = new Set(eff.materialIndices);
            const originals = materialsRef.current;
            const labels = materialDisplayNames(originals.map(item => isOriginalMaterial(item) ? item : { name: "" }));
            const materials = originals.flatMap((item, i) => indices.has(i) && isOriginalMaterial(item)
              ? [{ ...item, label: labels[i] }] : []);
            if (materials.length) {
              setForward({ effect: eff, materials, selected: [] });
            } else {
              await invoke("agent_workspace_open", { target: {
                toolHandoffId: crypto.randomUUID(),
                toolNewTask: { projectId: eff.projectId }, agentId: eff.agentId, draftText: eff.text ?? "", returnOrgId,
              } });
            }
            continue;
          }
          const params = new URLSearchParams();
          if (typeof eff.text === "string" && eff.text.trim()) {
            params.set("text", eff.text.trim().slice(0, 4_000));
          }
          const targetProjectId = (typeof eff.projectId === "string" && eff.projectId.trim())
            || "";
          if (targetProjectId) params.set("projectId", targetProjectId);
          if (typeof eff.agentId === "string" && eff.agentId.trim()) {
            params.set("agentId", eff.agentId.trim());
          }
          const qs = params.toString();
          await handleOpenUrl(qs ? `keyline://task/new?${qs}` : "keyline://task/new");
        } else if (eff.type === "send_to_partner") {
          const target = returnTargetRef.current;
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
              toolHandoffId: crypto.randomUUID(),
              ...toolPartnerDraftRoute(target.returnScope, returnOrgId, target.placement),
              draftText: eff.text ?? "",
              ...(attachments ? { attachments } : {}),
            },
          });
        } else if (eff.type === "confirm") {
          const afterAction = typeof eff.afterAction === "string" ? eff.afterAction.trim() : "";
          if (!afterAction) continue;
          setConfirmBusy(false);
          setConfirmPrompt({
            ...eff,
            afterAction,
            cancelAction: typeof eff.cancelAction === "string" && eff.cancelAction.trim() ? eff.cancelAction.trim() : undefined,
          });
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
              },
            });
          }
        } else if (eff.type === "host_clipboard_read") {
          const mode = eff.mode === "image" ? "image" : "text";
          let contextPayload: Record<string, unknown>;
          try {
            if (mode === "image") {
              if (!isTauri()) {
                contextPayload = { ok: false, mode, error: trCurrent("当前环境不支持读取剪贴板图片。", "Reading clipboard images is not supported in this environment.") };
              } else {
                const preview = await invoke<{ kind: string; imageBase64?: string }>("launcher_clipboard_preview");
                contextPayload = preview.kind === "image" && preview.imageBase64
                  ? { ok: true, mode, base64: preview.imageBase64, mimeType: "image/png", name: trCurrent("剪贴板图片.png", "clipboard-image.png") }
                  : { ok: false, mode, error: trCurrent("剪贴板中没有图片", "No image in clipboard") };
              }
            } else {
              let text = "";
              if (isTauri()) {
                const read = await invoke<string | null>("read_clipboard_text").catch(() => null);
                text = typeof read === "string" ? read : "";
              } else if (navigator.clipboard?.readText) {
                text = await navigator.clipboard.readText().catch(() => "");
              }
              contextPayload = { ok: true, mode, text };
            }
          } catch (err) {
            contextPayload = {
              ok: false,
              mode,
              error: typeof err === "string" ? err : err instanceof Error ? err.message : trCurrent("读取剪贴板失败", "Failed to read clipboard"),
            };
          }
          if (surfaceRef.current && dispatchActionRef.current) {
            await dispatchActionRef.current({
              surfaceId: surfaceRef.current.surfaceId,
              actionName: eff.afterAction,
              sourceComponentId: "__host_system__",
              context: contextPayload,
              dataModel: surfaceRef.current.dataModel,
            });
          }
        } else if (eff.type === "host_sample_color") {
          let contextPayload: Record<string, unknown>;
          if (!isTauri()) {
            contextPayload = { ok: false, error: trCurrent("请在 Keyline 桌面端中使用原生屏幕取色器。", "Please use the native screen color picker in the Keyline desktop app.") };
          } else {
            try {
              const picked = await invoke<string | null>("sample_screen_color");
              contextPayload = picked
                ? { ok: true, color: picked.toUpperCase() }
                : { ok: false, cancelled: true };
            } catch (err) {
              contextPayload = {
                ok: false,
                error: typeof err === "string" ? err : err instanceof Error ? err.message : trCurrent("屏幕取色失败。", "Failed to sample screen color."),
              };
            }
          }
          if (surfaceRef.current && dispatchActionRef.current) {
            await dispatchActionRef.current({
              surfaceId: surfaceRef.current.surfaceId,
              actionName: eff.afterAction,
              sourceComponentId: "__host_system__",
              context: contextPayload,
              dataModel: surfaceRef.current.dataModel,
            });
          }
        } else if (eff.type === "host_decode_qr") {
          let contextPayload: Record<string, unknown>;
          if (!isTauri()) {
            contextPayload = { ok: false, results: [], error: trCurrent("当前环境不支持原生二维码识别。", "Native QR code decoding is not supported in this environment.") };
          } else {
            try {
              const results = await invoke<string[]>("decode_qr_image", { base64: eff.base64 });
              contextPayload = { ok: true, results: Array.isArray(results) ? results : [] };
            } catch (err) {
              contextPayload = {
                ok: false,
                results: [],
                error: typeof err === "string" ? err : err instanceof Error ? err.message : trCurrent("二维码识别失败。", "Failed to decode QR code."),
              };
            }
          }
          if (surfaceRef.current && dispatchActionRef.current) {
            await dispatchActionRef.current({
              surfaceId: surfaceRef.current.surfaceId,
              actionName: eff.afterAction,
              sourceComponentId: "__host_system__",
              context: contextPayload,
              dataModel: surfaceRef.current.dataModel,
            });
          }
        } else if (eff.type === "host_search_files") {
          let contextPayload: Record<string, unknown>;
          if (!isTauri()) {
            contextPayload = { ok: false, query: eff.query, hits: [], error: trCurrent("当前环境不支持本地文件速查。", "Local file quick search is not supported in this environment.") };
          } else {
            try {
              const hits = await invoke<Array<{ name: string; path: string; parent: string; isDir: boolean }>>(
                "quick_search_local_files",
                { query: eff.query, limit: eff.limit ?? 30 },
              );
              contextPayload = { ok: true, query: eff.query, hits: Array.isArray(hits) ? hits : [] };
            } catch (err) {
              contextPayload = {
                ok: false,
                query: eff.query,
                hits: [],
                error: typeof err === "string" ? err : err instanceof Error ? err.message : trCurrent("搜索本地文件失败。", "Failed to search local files."),
              };
            }
          }
          if (surfaceRef.current && dispatchActionRef.current) {
            await dispatchActionRef.current({
              surfaceId: surfaceRef.current.surfaceId,
              actionName: eff.afterAction,
              sourceComponentId: "__host_system__",
              context: contextPayload,
              dataModel: surfaceRef.current.dataModel,
            });
          }
        } else if (eff.type === "host_open_path") {
          if (isTauri() && eff.path) {
            await invoke("quick_open_local_path", { path: eff.path, reveal: Boolean(eff.reveal) });
          }
        }
      } catch (err) {
        showToast(typeof err === "string" ? err : err instanceof Error ? err.message : trCurrent("操作失败", "Action failed"), "error");
      }
    }
  }, [handleOpenUrl, showToast, returnOrgId, toolId]);

  const applyResponse = useCallback((res: A2UIResponse) => {
    if (res.sessionId) sessionIdRef.current = res.sessionId;
    if (res.messages.length > 0) {
      const next = applyA2UIMessages(surfaceRef.current, res.messages);
      surfaceRef.current = next;
      setSurface(next);
    }
    void runEffects(res.effects);
  }, [runEffects]);

  // Serialize initialInput so memoized callers don't unnecessarily re-init
  const question = typeof initialInput?.keylineQuestion === "string" ? initialInput.keylineQuestion.trim() : "";
  const origin = toolReturnRoute(returnScope);
  const inputSignature = JSON.stringify(initialInput ?? {});

  useEffect(() => {
    setWebviewFallback(false);
    setForward(null);
  }, [toolId, uiKind]);

  useEffect(() => {
    if (isPluginWebview) {
      setLoading(false);
      setError("");
      return;
    }
    let cancelled = false;
    let unlistenUpdates: (() => void) | null = null;
    const bufferedUpdates: Array<{ sessionId: string; update: A2UIResponse }> = [];
    setLoading(true);
    setError("");
    setSurface(null);

    const parsedInput = JSON.parse(inputSignature) as Record<string, unknown>;
    // A mounted tool can acquire a task when Ask succeeds. Update host routing
    // without throwing away the tool's current session and filters.
    const bootOrigin = toolReturnRoute(returnTargetRef.current.returnScope);
    parsedInput.keylineReturnAvailable = bootOrigin ? true : undefined;
    parsedInput.keylineReturnKind = bootOrigin?.taskId ? "task" : bootOrigin?.channelId ? "channel" : undefined;
    delete parsedInput.keylineHistoryAvailable;
    drops.current.clear();
    historyOrg.current = undefined;
    setSavingWork(null);
    setPickRequest(undefined);
    setSavedBinding(undefined);
    setConfirmPrompt(null);
    setConfirmBusy(false);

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
          if (presentation !== "inline" && isTauri()) {
            const scope = returnOrgId ? {orgId:returnOrgId} : await invoke<{orgId?:string}>("agent_workspace_rpc",
              {method:"work_history_scope",args:{}}).catch(()=>undefined);
            if (cancelled) return;
            historyOrg.current = scope?.orgId;
            if (scope?.orgId) parsedInput.keylineHistoryAvailable = true;
          }
          if (parsedInput.keylineExtractTables === true && Array.isArray(parsedInput.keylineMaterials)) {
            delete parsedInput.keylineExtractTables;
            // Keep originals in materialsRef for the separate, opt-in attachment step.
            parsedInput.keylineMaterials = await extractTableMaterials(parsedInput.keylineMaterials);
            if (cancelled) return;
          }
          const res = await invoke<A2UIResponse>("agent_workspace_rpc", {
            method: "tool_a2ui_init",
            args: {
              toolId,
              ...(historyOrg.current || returnOrgId ? { sourceOrgId: historyOrg.current || returnOrgId } : {}),
              input: parsedInput,
              presentation,
              ...(presentation === "inline" ? { silentUsage: true } : {}),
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
          const msg = typeof err === "string"
            ? err
            : err instanceof Error
              ? err.message
              : trCurrent("加载小工具面板失败。", "Failed to load Micro-Tool panel.");
          if (!controller && /WebView 界面/.test(msg)) {
            setWebviewFallback(true);
            setError("");
          } else {
            setError(msg);
          }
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
  }, [applyResponse, controller, inputSignature, isPluginWebview, presentation, retryNonce, returnOrgId, toolId]);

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
  dispatchActionRef.current = handleUserAction;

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
  }, [handleUserAction, secretPrompt, secretSaving, secretValue, showToast, toolId, toolSecretCopy.savedToastLabel, toolSecretCopy.submitErrorFallback]);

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

  const handleDataChange = useCallback((nextDataModel: Record<string, unknown>) => {
    setSurface((prev) => (prev ? { ...prev, dataModel: nextDataModel } : prev));
  }, []);

  if (isPluginWebview) {
    return (
      <div className="a2ui-root" data-presentation={presentation}>
        <PluginMicroToolWebviewHost
          toolId={toolId}
          pluginSlug={pluginSlug}
          toolSlug={pluginToolSlug}
          title={title}
          initialInput={initialInput}
          captureContextRef={captureContextRef ? pluginContext : undefined}
          returnScope={returnScope}
          returnOrgId={returnOrgId}
          placement={placement}
          onToast={(text, tone) => showToast(`${title || pluginSlug || tr("小工具", "Tool")} · ${text}`, tone)}
          onOpenTool={(nextToolId, nextInput, pinned) => {
            onOpenToolRef.current?.(nextToolId, nextInput, pinned);
          }}
          onOpenLink={(url) => {
            void handleOpenUrl(url);
          }}
        />
      </div>
    );
  }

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

  // Older tools may only understand the files. Keep the user's intent visible
  // without ever treating it as a row of data or a request to run a command.
  const showQuestion = question && surface && !Object.values(surface.components).some(c =>
    (c.type === "Text" && typeof c.text === "string" && c.text.includes(question))
    || (c.type === "CodeBlock" && typeof c.code === "string" && c.code.includes(question)));
  return (
    <div ref={contextRoot} className="a2ui-root" data-presentation={presentation}>
      {showQuestion && <details className="a2ui-original-question">
        <summary>{tr("本次问题", "Your question")} · {question.slice(0, 90)}</summary>
        <div>{question}</div>
      </details>}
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
            rememberDrop={rememberDrop}
            pickHistory={historyOrg.current ? (accept,limit,extensions,bytes)=>{
              if (historyOrg.current) setPickRequest({accept,orgId:historyOrg.current,limit,extensions,bytes});
            } : undefined}
            surface={surface}
            selectChartPoints={!!captureContextRef}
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
      {pickRequest && <WorkFilePicker request={pickRequest} onClose={()=>setPickRequest(undefined)}/>}
      {savingWork && (
        <SaveWorkDialog request={savingWork} toolId={toolId} question={question}
          origin={savedBinding?.taskId ?? workBinding?.taskId ?? origin?.taskId}
          binding={savedBinding ?? workBinding} onClose={()=>setSavingWork(null)}
          onSaved={task=>setSavedBinding({taskId:task.id,projectId:task.projectId,updatedAt:task.updatedAt})} />
      )}
      {forward && (
        <div className="a2ui-secret-backdrop" data-tool-context-ignore role="dialog" aria-modal="true"
          aria-label={tr("转交伙伴", "Hand off to a partner")}
          onKeyDown={event => { if (event.key === "Escape" && !forwarding) setForward(null); }}>
          <form className="a2ui-secret-sheet" onSubmit={async event => {
            event.preventDefault();
            if (forwarding) return;
            setForwarding(true);
            try {
              const { effect, materials, selected } = forward;
              const attachments = selected.map(index => {
                const item = materials[index];
                return {
                  id: crypto.randomUUID(), name: item.name, type: item.mime,
                  base64: item.base64 ?? bytesToBase64(new TextEncoder().encode(item.text)),
                };
              });
              await invoke("agent_workspace_open", { target: {
                toolHandoffId: crypto.randomUUID(),
                toolNewTask: { projectId: effect.projectId }, agentId: effect.agentId,
                draftText: forward.includeQuestion && question && !effect.text?.includes(question)
                  ? [question, effect.text].filter(Boolean).join("\n\n") : effect.text ?? "",
                attachments, returnOrgId,
              } });
              setForward(null);
            } catch (error) {
              showToast(String(error), "error");
            } finally {
              setForwarding(false);
            }
          }}>
            <div className="a2ui-secret-title">{tr("附上原始材料？", "Include original materials?")}</div>
            <p className="a2ui-secret-desc">{tr("分析结果会加入新任务草稿。可另选最多 6 份原件，确认后再发送。", "The result goes into a new task draft. Optionally attach up to six originals and review before sending.")}</p>
            <div style={{ maxHeight: "35vh", overflow: "auto" }}>
              {question && !forward.effect.text?.includes(question) &&
                <label className="a2ui-secret-label" style={{ justifyContent: "flex-start", overflowWrap: "anywhere" }}>
                  <input type="checkbox" checked={!!forward.includeQuestion} disabled={forwarding}
                    onChange={e => setForward({ ...forward, includeQuestion: e.target.checked })} />
                  {tr("附上本次问题", "Include my question")} · {question}
                </label>}
              {forward.materials.map((file, index) => {
                const checked = forward.selected.includes(index);
                return <label key={index} className="a2ui-secret-label" style={{ justifyContent: "flex-start", overflowWrap: "anywhere" }}>
                  <input type="checkbox" checked={checked} disabled={forwarding || (!checked && forward.selected.length >= 6)}
                    onChange={() => setForward({ ...forward, selected: checked
                      ? forward.selected.filter(i => i !== index) : [...forward.selected, index] })}/>
                  {file.label}
                </label>;
              })}
            </div>
            <div className="a2ui-secret-actions">
              <Button type="button" size="small" variant="glass" disabled={forwarding} onClick={() => setForward(null)}>{tr("取消", "Cancel")}</Button>
              <Button type="submit" size="small" variant="filled" disabled={forwarding} autoFocus>
                {forward.selected.length ? tr("带入结果和 {n} 份原件", "Include result and {n} originals", { n: forward.selected.length })
                  : tr("只带入结果", "Use result only")}
              </Button>
            </div>
          </form>
        </div>
      )}
      {confirmPrompt && (
        <div
          className="a2ui-secret-backdrop"
          data-tool-context-ignore
          role="dialog"
          aria-modal="true"
          aria-label={confirmPrompt.title || tr("确认操作", "Confirm action")}
          onMouseDown={(e) => {
            if (e.target === e.currentTarget && !confirmBusy) {
              const pending = confirmPrompt;
              setConfirmPrompt(null);
              if (pending.cancelAction && surfaceRef.current) {
                void handleUserAction({
                  surfaceId: surfaceRef.current.surfaceId,
                  actionName: pending.cancelAction,
                  sourceComponentId: "__host_confirm__",
                  context: { ...(pending.context ?? {}), confirmed: false },
                  dataModel: surfaceRef.current.dataModel,
                });
              }
            }
          }}
          onKeyDown={(e) => {
            if (e.key === "Escape" && !confirmBusy) {
              e.preventDefault();
              e.stopPropagation();
              const pending = confirmPrompt;
              setConfirmPrompt(null);
              if (pending.cancelAction && surfaceRef.current) {
                void handleUserAction({
                  surfaceId: surfaceRef.current.surfaceId,
                  actionName: pending.cancelAction,
                  sourceComponentId: "__host_confirm__",
                  context: { ...(pending.context ?? {}), confirmed: false },
                  dataModel: surfaceRef.current.dataModel,
                });
              }
            }
          }}
        >
          <form
            className="a2ui-secret-sheet"
            onSubmit={async (e) => {
              e.preventDefault();
              if (confirmBusy) return;
              const pending = confirmPrompt;
              setConfirmBusy(true);
              try {
                setConfirmPrompt(null);
                if (surfaceRef.current) {
                  await handleUserAction({
                    surfaceId: surfaceRef.current.surfaceId,
                    actionName: pending.afterAction,
                    sourceComponentId: "__host_confirm__",
                    context: { ...(pending.context ?? {}), confirmed: true },
                    dataModel: surfaceRef.current.dataModel,
                  });
                }
              } finally {
                setConfirmBusy(false);
              }
            }}
          >
            <div className="a2ui-secret-title">{confirmPrompt.title || tr("确认操作", "Confirm action")}</div>
            {confirmPrompt.message && (
              <p className="a2ui-secret-desc">{confirmPrompt.message}</p>
            )}
            <div className="a2ui-secret-actions">
              <Button
                type="button"
                variant="glass"
                size="small"
                disabled={confirmBusy}
                autoFocus={confirmPrompt.tone === "danger"}
                onClick={() => {
                  const pending = confirmPrompt;
                  setConfirmPrompt(null);
                  if (pending.cancelAction && surfaceRef.current) {
                    void handleUserAction({
                      surfaceId: surfaceRef.current.surfaceId,
                      actionName: pending.cancelAction,
                      sourceComponentId: "__host_confirm__",
                      context: { ...(pending.context ?? {}), confirmed: false },
                      dataModel: surfaceRef.current.dataModel,
                    });
                  }
                }}
              >
                {confirmPrompt.cancelLabel || tr("取消", "Cancel")}
              </Button>
              <Button
                type="submit"
                variant="filled"
                size="small"
                disabled={confirmBusy}
                autoFocus={confirmPrompt.tone !== "danger"}
                className={confirmPrompt.tone === "danger" ? "a2ui-btn-danger" : undefined}
              >
                {confirmPrompt.confirmLabel || tr("确认", "Confirm")}
              </Button>
            </div>
          </form>
        </div>
      )}
      {secretPrompt && (
        <div
          className="a2ui-secret-backdrop"
          data-tool-context-ignore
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
    </div>
  );
}
