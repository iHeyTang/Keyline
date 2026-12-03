import { useEffect, useEffectEvent, useMemo, useRef, useState } from "react";
import { Channel, invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { KEYLINE_CHANNEL, type JsonValue, type LaunchData, type SearchContext } from "../../../packages/sdk/index.js";
import { ExtensionViewHeader } from "../ExtensionViewHeader";
import type { DesktopContext } from "../api";
import type { CustomTool, ToolLayout } from "../installed-types";
import { useExtensionEscape } from "../useExtensionEscape";
import { createRecordBridge } from "./record-requests";
import { createMoleMonitorBridge } from "./mole-monitor";
import { systemUtilityRequest } from "./system-utility-requests";
import { commandArguments } from "./web-commands";
import "./custom-view.css";

type PendingCapture = { id: number; finish: (state: JsonValue | undefined, error?: string) => void };
type Frame = { token: string; ready: boolean; canCapture: boolean };

interface CustomExtensionViewProps {
  extensionId: string;
  title: string;
  tool: CustomTool;
  input?: string;
  layout: ToolLayout;
  context?: DesktopContext;
  searchContext?: SearchContext;
  primaryLanguage?: string;
  state?: JsonValue;
  standalone?: boolean;
  embedded?: boolean;
  canOpenAgent: boolean;
  canCopy: boolean;
  canWriteImage?: boolean;
  canCaptureClipboard?: boolean;
  canGenerateText?: boolean;
  canPickColor: boolean;
  canSaveFiles: boolean;
  canUseRecords: boolean;
  canSearchFiles: boolean;
  canManageHosts?: boolean;
  canManageMole?: boolean;
  canManageHomebrew?: boolean;
  onBack: () => void;
  onReady?: () => void;
  onUse?: () => void;
  onSaveViewState?: (state: JsonValue) => void;
}

const MAX_CAPTURE_BYTES = 512 * 1024;
const CAPTURE_TIMEOUT = 120_000;
const MAX_CLIPBOARD_LENGTH = 8 * 1024 * 1024;
const MAX_CLIPBOARD_IMAGE = 64 * 1024 * 1024;
const MAX_AI_INPUT_LENGTH = 8_000;
const MAX_EXPORT_BYTES = 96 * 1024 * 1024;
const MAX_EXPORT_NAME_LENGTH = 256;
const FRAME_LOAD_TIMEOUT = 8000;
const MAX_HOSTS_BYTES = 256 * 1024;

function createFrame(): Frame {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  const token = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return { token, ready: false, canCapture: false };
}

function urlFor(extensionId: string, entry: string, token: string) {
  // Wry maps custom protocols to a .localhost origin in WebView2.
  const origin = navigator.platform.startsWith("Win") ? "http://keyline-view.localhost" : "keyline-view://localhost";
  const path = entry.split("/").map(encodeURIComponent).join("/");
  const params = new URLSearchParams({ surface: "body", token });
  return `${origin}/${encodeURIComponent(extensionId)}/${path}#${params}`;
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object";
}

function captureValue(value: unknown): JsonValue | undefined {
  try {
    const json = JSON.stringify(value);
    if (json !== undefined && json.length <= MAX_CAPTURE_BYTES
      && new TextEncoder().encode(json).length <= MAX_CAPTURE_BYTES) return JSON.parse(json);
  } catch {
    // The captured state must be representable as bounded JSON.
  }
}

function validHostsText(value: unknown): value is string {
  return typeof value === "string" && value.length <= MAX_HOSTS_BYTES
    && new TextEncoder().encode(value).length <= MAX_HOSTS_BYTES;
}

export function CustomExtensionView({
  extensionId, title, tool, input, layout, context, searchContext, primaryLanguage, state, standalone, embedded,
  canOpenAgent, canCopy, canWriteImage, canCaptureClipboard, canGenerateText, canPickColor, canSaveFiles, canUseRecords, canSearchFiles,
  canManageHosts, canManageMole, canManageHomebrew,
  onBack, onReady, onUse, onSaveViewState,
}: CustomExtensionViewProps) {
  const body = useRef<HTMLIFrameElement>(null);
  const saving = useRef(false);
  const capture = useRef<PendingCapture | undefined>(undefined);
  const captureSequence = useRef(0);
  const recordBridge = useMemo(() => createRecordBridge(extensionId), [extensionId]);
  const [frame] = useState(createFrame);
  const moleMonitor = useMemo(
    () => createMoleMonitorBridge(frame.token, () => body.current?.contentWindow, standalone),
    [frame, standalone],
  );
  const [loadError, setLoadError] = useState(false);
  const notifyReady = useEffectEvent(() => onReady?.());
  const notifyUse = useEffectEvent(() => onUse?.());
  const saveReturnState = useEffectEvent(async () => {
    if (!onSaveViewState) return;
    const captured = await captureForLauncher();
    if (captured !== undefined) onSaveViewState(captured);
  });

  useEffect(() => recordBridge.dispose, [recordBridge]);
  useEffect(() => {
    if (canManageMole && extensionId === "keyline.mole") return moleMonitor.observeVisibility();
  }, [canManageMole, extensionId, moleMonitor]);
  useEffect(() => () => { capture.current?.finish(undefined, "扩展页面已关闭。"); }, []);

  async function captureForLauncher(): Promise<JsonValue | undefined> {
    const target = body.current?.contentWindow;
    if (!target || !frame.canCapture) return;
    return new Promise((resolve, reject) => {
      if (capture.current) {
        reject("正在保留扩展状态。");
        return;
      }
      const id = ++captureSequence.current;
      const timeout = window.setTimeout(() => finish(undefined, "读取扩展状态超时，请重试。"), CAPTURE_TIMEOUT);
      const finish: PendingCapture["finish"] = (value, error) => {
        window.clearTimeout(timeout);
        capture.current = undefined;
        if (error) reject(error);
        else resolve(value);
      };
      capture.current = { id, finish };
      target.postMessage({ channel: KEYLINE_CHANNEL, token: frame.token, type: "capture", id }, "*");
    });
  }

  useEffect(() => {
    const theme = matchMedia("(prefers-color-scheme: dark)");
    const appearance = (): LaunchData["appearance"] => theme.matches ? "dark" : "light";
    const frameWindow = () => body.current?.contentWindow;
    const send = (payload: Record<string, unknown>, transfer: Transferable[] = []) => {
      // The sandboxed frame has an opaque origin. Its window and token identify the running view.
      frameWindow()?.postMessage({ channel: KEYLINE_CHANNEL, token: frame.token, ...payload }, "*", transfer);
    };
    const timeout = window.setTimeout(() => { if (!frame.ready) setLoadError(true); }, FRAME_LOAD_TIMEOUT);
    const onTheme = () => {
      const style = document.documentElement.style;
      send({ type: "appearance", appearance: appearance(), colors: {
        accent: style.getPropertyValue("--desktop-accent"),
        selection: style.getPropertyValue("--desktop-selection"),
        selectionText: style.getPropertyValue("--desktop-selection-text"),
        selectionShade: style.getPropertyValue("--desktop-selection-shade"),
      } });
    };
    const colors = new MutationObserver(onTheme);
    let disposed = false;
    const recordsChanged = canUseRecords ? listen<string>("extension-records-changed", ({ payload }) => {
      if (disposed || payload !== extensionId) return;
      if (frame.ready) send({ type: "records-changed" });
    }).catch(() => undefined) : undefined;

    function onMessage(event: MessageEvent<unknown>) {
      const data = event.data;
      if (event.origin !== "null" || !event.source || event.source !== frameWindow() || !record(data)
        || data.channel !== KEYLINE_CHANNEL || data.token !== frame.token) return;
      if (data.type === "appearance-ready") {
        onTheme();
        return;
      }
      if (data.type === "ready") {
        const launch: LaunchData = { input, layout, context, searchContext, primaryLanguage, state, appearance: appearance() };
        send({ type: "init", launch });
        if (!frame.ready) {
          frame.ready = true;
          body.current?.focus({ preventScroll: true });
          setLoadError(false);
          notifyReady();
        }
        return;
      }
      if (!frame.ready) return;
      if ((data.type === "mole-monitor-start" || data.type === "mole-monitor-stop")
          && canManageMole && extensionId === "keyline.mole"
          && typeof data.id === "number" && Number.isSafeInteger(data.id) && data.id > 0) {
        if (data.type === "mole-monitor-start") moleMonitor.start(data.id);
        else moleMonitor.stop(data.id);
      } else if (data.type === "back") {
        onBack();
      } else if (data.type === "capture-handler" && typeof data.available === "boolean") {
        frame.canCapture = data.available;
      } else if (data.type === "capture-response") {
        const pending = capture.current;
        if (!pending || pending.id !== data.id) return;
        const value = captureValue(data.value);
        const valid = data.ok === true && (data.value === undefined || value !== undefined);
        pending.finish(value, valid ? undefined : "无法保留扩展状态，请重试。");
      } else if (data.type === "request" && typeof data.id === "number" && Number.isSafeInteger(data.id)) {
        const id = data.id;
        const fail = (error: unknown, fallback: string) => send({
          type: "response", id, ok: false, error: typeof error === "string" ? error : fallback,
        });
        const markUsed = () => { if (frameWindow() === event.source) notifyUse(); };
        const args = data.args;
        if (data.method === "commands.run" && record(args) && typeof args.commandId === "string"
            && /^[a-z][a-z0-9_]{0,31}$/.test(args.commandId) && record(args.arguments)) {
          const commandId = args.commandId;
          void commandArguments(args.arguments).then((payload) => {
            if (frameWindow() !== event.source) return;
            return invoke("extension_run_command", { extensionId, commandId, ...payload });
          }).then(
            (value) => {
              if (frameWindow() === event.source) send({ type: "response", id, ok: true, value });
            },
            (error: unknown) => {
              if (frameWindow() === event.source) fail(error, "扩展命令执行失败。");
            },
          );
        } else if (data.method === "agent.open" && canOpenAgent && record(args)
            && typeof args.prompt === "string" && args.prompt.length <= 2000
            && typeof args.label === "string" && args.label.length <= 120 && captureValue(args.context) !== undefined) {
          void saveReturnState().then(() => {
            if (frameWindow() !== event.source) throw "扩展页面已关闭。";
            return invoke("extension_open_agent", { extensionId, prompt: args.prompt, label: args.label, context: args.context });
          }).then(
            () => send({ type: "response", id, ok: true }),
            (error: unknown) => fail(error, "无法打开 Agent。"),
          );
        } else if (data.method === "clipboard.writeText" && canCopy && record(args)
            && typeof args.text === "string" && args.text.length <= MAX_CLIPBOARD_LENGTH) {
          const preventCapture = canCaptureClipboard && args.preventCapture === true;
          void invoke("extension_view_copy_text", { extensionId, text: args.text, preventCapture }).then(
            () => {
              markUsed();
              send({ type: "response", id, ok: true });
            },
            (error: unknown) => fail(error, "无法写入剪贴板。"),
          );
        } else if (data.method === "clipboard.writeImage" && canWriteImage && record(args)
            && args.image instanceof Blob && args.image.type === "image/png"
            && args.image.size > 0 && args.image.size <= MAX_CLIPBOARD_IMAGE) {
          void args.image.arrayBuffer().then(async (bytes) => {
            if (frameWindow() !== event.source) return;
            await invoke("extension_view_copy_image", bytes, { headers: {
              "Keyline-Extension-Id": extensionId,
              ...(canCaptureClipboard && args.preventCapture === true ? { "Keyline-Prevent-Capture": "true" } : {}),
            } });
            markUsed();
            send({ type: "response", id, ok: true });
          }).catch((error: unknown) => fail(error, "无法复制图片。"));
        } else if (data.method === "clipboard.captureStatus" && canCaptureClipboard) {
          void invoke<boolean>("extension_clipboard_capture_status", { extensionId }).then(
            (value) => send({ type: "response", id, ok: true, value }),
            (error: unknown) => fail(error, "无法读取剪贴板记录状态。"),
          );
        } else if (data.method === "clipboard.setCaptureEnabled" && canCaptureClipboard && record(args)
            && typeof args.enabled === "boolean") {
          void invoke("extension_clipboard_set_capture", { extensionId, enabled: args.enabled }).then(
            () => send({ type: "response", id, ok: true }),
            (error: unknown) => fail(error, "无法更新剪贴板记录状态。"),
          );
        } else if (data.method === "ai.generateText" && canGenerateText && record(args)
            && typeof args.system === "string" && args.system.length <= MAX_AI_INPUT_LENGTH
            && typeof args.prompt === "string" && args.prompt.length <= MAX_AI_INPUT_LENGTH
            && (args.configurationKey === undefined || (typeof args.configurationKey === "string" && /^[a-f0-9]{64}$/.test(args.configurationKey)))) {
          void invoke<string>("extension_generate_text", {
            extensionId, system: args.system, prompt: args.prompt, configurationKey: args.configurationKey,
          }).then(
            (value) => send({ type: "response", id, ok: true, value }),
            (error: unknown) => fail(error, "AI 文本生成失败。"),
          );
        } else if (data.method === "ai.getConfigurationKey" && canGenerateText) {
          void invoke<string>("extension_ai_configuration_key", { extensionId }).then(
            (value) => send({ type: "response", id, ok: true, value }),
            (error: unknown) => fail(error, "无法读取 AI 配置版本。"),
          );
        } else if (data.method === "screen.pickColor" && canPickColor) {
          void invoke<string | null>("extension_view_pick_color", { extensionId }).then(
            (value) => {
              if (frameWindow() !== event.source) return;
              if (value) markUsed();
              send({ type: "response", id, ok: true, value });
            },
            (error: unknown) => fail(error, "无法从屏幕取色。"),
          );
        } else if (data.method === "files.save" && canSaveFiles && record(args)
            && typeof args.name === "string" && args.name.length <= MAX_EXPORT_NAME_LENGTH
            && args.data instanceof Blob && args.data.size <= MAX_EXPORT_BYTES) {
          if (saving.current) {
            fail("已有文件正在保存。", "无法保存文件。");
            return;
          }
          saving.current = true;
          const name = btoa(String.fromCharCode(...new TextEncoder().encode(args.name)));
          void args.data.arrayBuffer().then(async (bytes) => {
            if (frameWindow() !== event.source) return;
            const value = await invoke<boolean>("extension_view_save_file", bytes, {
              headers: {
                "Keyline-Extension-Id": extensionId,
                "Keyline-Suggested-Name": name,
              },
            });
            if (value) markUsed();
            send({ type: "response", id, ok: true, value });
          }).catch((error: unknown) => fail(error, "无法保存文件。"))
            .finally(() => { saving.current = false; });
        } else if (canManageHosts && extensionId === "keyline.hosts"
            && typeof data.method === "string" && data.method.startsWith("hosts.")) {
          const operation = data.method.slice("hosts.".length);
          let request: Record<string, unknown>;
          if (["status", "requestAuthorization", "openSettings"].includes(operation)) {
            request = { operation };
          } else if (operation === "apply" && record(args)
              && validHostsText(args.expected) && validHostsText(args.content)) {
            request = { operation, expected: args.expected, content: args.content };
          } else if (operation === "restore" && record(args) && validHostsText(args.expected)) {
            request = { operation, expected: args.expected };
          } else {
            fail("Hosts 请求无效。", "Hosts 请求无效。");
            return;
          }
          void invoke("extension_hosts", { extensionId, request }).then((value) => {
            if (frameWindow() !== event.source) return;
            if (operation === "apply" || operation === "restore") markUsed();
            send({ type: "response", id, ok: true, value });
          }).catch((error: unknown) => fail(error, "Hosts 操作失败。"));
        } else if (typeof data.method === "string" && (
          (canManageMole && extensionId === "keyline.mole" && data.method.startsWith("mole."))
          || (canManageHomebrew && extensionId === "keyline.homebrew" && data.method.startsWith("homebrew."))
        )) {
          const request = systemUtilityRequest(data.method, record(args) ? args : undefined);
          if (!request) {
            fail("系统工具请求无效。", "系统工具请求无效。");
            return;
          }
          const isMole = extensionId === "keyline.mole";
          const command = isMole ? "extension_mole" : "extension_homebrew";
          const updates = isMole && data.progress === true ? new Channel<string>() : null;
          if (updates) {
            updates.onmessage = (line) => {
              if (frameWindow() === event.source) send({ type: "mole-progress", id, line });
            };
          }
          void invoke(command, isMole ? { extensionId, request, updates } : { extensionId, request }).then((value) => {
            if (frameWindow() !== event.source) return;
            if (record(value) && (value.started === true || value.code === 0)) markUsed();
            send({ type: "response", id, ok: true, value });
          }).catch((error: unknown) => {
            if (frameWindow() === event.source) fail(error, "系统工具操作失败。");
          });
        } else if (canSearchFiles && typeof data.method === "string" && data.method.startsWith("localFiles.")) {
          const operation = data.method.slice("localFiles.".length);
          const fields = record(args) ? { path: args.path, mode: args.mode, query: args.query } : {};
          const call = operation === "chooseFolder" ? invoke("extension_choose_folder", { extensionId })
            : invoke("extension_local_files", { extensionId, operation, ...fields });
          void call.then((value) => {
            if (operation === "open") markUsed();
            send({ type: "response", id, ok: true, value });
          })
            .catch((error: unknown) => fail(error, "文件操作失败。"));
        } else if (canUseRecords && typeof data.method === "string" && data.method.startsWith("records.")) {
          const isCurrent = () => frameWindow() === event.source;
          void recordBridge.request(data.method, args, isCurrent).then((value) => {
            if (data.method === "records.commit") markUsed();
            if (isCurrent()) send({ type: "response", id, ok: true, value }, value instanceof ArrayBuffer ? [value] : []);
          }).catch((error: unknown) => {
            if (isCurrent()) fail(error instanceof Error ? error.message : error, "无法访问扩展记录。");
          });
        } else {
          fail("此扩展请求不可用。", "此扩展请求不可用。");
        }
      }
    }

    colors.observe(document.documentElement, { attributes: true, attributeFilter: ["style"] });
    window.addEventListener("message", onMessage);
    theme.addEventListener("change", onTheme);
    onTheme();
    return () => {
      disposed = true;
      colors.disconnect();
      void recordsChanged?.then((unlisten) => unlisten?.());
      window.clearTimeout(timeout);
      window.removeEventListener("message", onMessage);
      theme.removeEventListener("change", onTheme);
    };
  }, [canOpenAgent, canCopy, canCaptureClipboard, canGenerateText, canWriteImage, canSaveFiles, canUseRecords, canSearchFiles, canManageHosts,
    canManageMole, canManageHomebrew, context, extensionId,
    frame, input, layout, moleMonitor, onBack, primaryLanguage, recordBridge, searchContext, state]);

  useExtensionEscape(embedded ? undefined : onBack);

  if (embedded) {
    return (
      <div className="custom-extension-view custom-extension-view-embedded">
        {loadError && <p className="custom-extension-error keyline-error-text" role="alert">扩展页面加载超时。</p>}
        <iframe ref={body} className="custom-extension-body" title={`${title}内容`}
          sandbox="allow-scripts" referrerPolicy="no-referrer"
          src={urlFor(extensionId, tool.entry, frame.token)} />
      </div>
    );
  }

  return (
    <main className="launcher custom-extension-view">
      <ExtensionViewHeader title={title} onBack={onBack} pinned={standalone} captureForLauncher={captureForLauncher} />
      {loadError && <p className="custom-extension-error keyline-error-text" role="alert">扩展页面加载超时。</p>}
      <iframe ref={body} className="custom-extension-body" title={`${title}内容`}
        sandbox="allow-scripts" referrerPolicy="no-referrer"
        src={urlFor(extensionId, tool.entry, frame.token)} />
    </main>
  );
}
