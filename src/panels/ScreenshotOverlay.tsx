import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
} from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { Tooltip } from "../../packages/ui/index.js";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import remend from "remend";

const SHOT_REMARK_PLUGINS = [remarkGfm];

const ShotPeekMarkdown = memo(function ShotPeekMarkdown({
  output,
  streaming,
}: {
  output: string;
  streaming: boolean;
}) {
  return (
    <Markdown remarkPlugins={SHOT_REMARK_PLUGINS}>
      {streaming ? remend(output) : output}
    </Markdown>
  );
});
import type { AgentProfile, QuickAction } from "../../packages/agent/protocol.ts";
import { selectInlineContextActions } from "../shared/context-quick-actions";
import {
  ANNOTATION_COLORS,
  annotationsSignature,
  bakeAnnotatedScreenshotPng,
  clampUnit,
  computeArrowGeometry,
  isMeaningfulAnnotation,
  loadPngBase64Image,
  normalizeUnitBox,
  renderMosaicPreviewCanvas,
  type AnnotationColor,
  type AnnotationTool,
  type ShotAnnotation,
} from "../shared/screenshot-annotations";
import { useImeCompositionGuard } from "../shared/useImeGuard";
import { useVoiceDictation } from "../shared/useVoiceDictation";
import { useI18n, tr as globalTr } from "../shared/i18n";
import { PartnerAvatar } from "./PartnerAvatar";
import "./screenshot-overlay.css";

interface ScreenshotSessionMeta {
  id: string;
  width: number;
  height: number;
  scale: number;
  backdropBase64?: string;
}

interface SelectionRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

type HandleDir = "nw" | "n" | "ne" | "e" | "se" | "s" | "sw" | "w";

type DragInteraction =
  | { kind: "create"; startX: number; startY: number }
  | { kind: "move"; startX: number; startY: number; origin: SelectionRect }
  | { kind: "resize"; dir: HandleDir; startX: number; startY: number; origin: SelectionRect }
  | { kind: "annotate"; tool: Exclude<AnnotationTool, "none">; startX: number; startY: number; color: string };

interface QuickStreamEvent {
  streamId: string;
  agentId?: string;
  agentName?: string;
  assistantMessageId?: string;
  channelId?: string;
  type: "delta" | "done" | "aborted" | "error";
  text?: string;
  error?: string;
}

interface QuickPeekState {
  streamId: string;
  title: string;
  actionId: string;
  agentId?: string;
  agentName?: string;
  registeredMessageId?: string;
  registeredChannelId?: string;
  prompt: string;
  displayPrompt: string;
  status: "running" | "streaming" | "done" | "error";
  output: string;
  usedLocalOcr?: boolean;
  copied?: boolean;
  copiedImage?: boolean;
  history: Array<{ role: "user" | "assistant"; content: string }>;
}

interface QuickChip {
  id: string;
  label: string;
  actionId: string;
  kind: "peek";
}

function getShotPeekTweakChips(): readonly string[] {
  return [
    globalTr("更精简", "More concise"),
    globalTr("提取待办", "Extract action items"),
    globalTr("翻译成中文", "Translate to Chinese"),
    globalTr("翻译成英文", "Translate to English"),
  ];
}

function getDefaultShotChips(): QuickChip[] {
  return [
    { id: "ocr", label: globalTr("提取文字", "Extract Text"), actionId: "ocr_image", kind: "peek" },
    { id: "translate", label: globalTr("翻译图文", "Translate"), actionId: "translate_image", kind: "peek" },
    { id: "explain", label: globalTr("解释界面", "Explain UI"), actionId: "explain_image", kind: "peek" },
  ];
}

const HANDLES: HandleDir[] = ["nw", "n", "ne", "e", "se", "s", "sw", "w"];
const MIN_SELECTION = 8;

function clamp(value: number, min: number, max: number) {
  return Math.max(min, Math.min(max, value));
}

function normalizeRect(x1: number, y1: number, x2: number, y2: number, vw: number, vh: number): SelectionRect {
  const left = clamp(Math.min(x1, x2), 0, vw);
  const top = clamp(Math.min(y1, y2), 0, vh);
  const right = clamp(Math.max(x1, x2), 0, vw);
  const bottom = clamp(Math.max(y1, y2), 0, vh);
  return { x: left, y: top, w: right - left, h: bottom - top };
}

function resizeRect(
  origin: SelectionRect,
  dir: HandleDir,
  dx: number,
  dy: number,
  vw: number,
  vh: number,
): SelectionRect {
  let x1 = origin.x;
  let y1 = origin.y;
  let x2 = origin.x + origin.w;
  let y2 = origin.y + origin.h;

  if (dir.includes("w")) x1 += dx;
  if (dir.includes("e")) x2 += dx;
  if (dir.includes("n")) y1 += dy;
  if (dir.includes("s")) y2 += dy;

  const next = normalizeRect(x1, y1, x2, y2, vw, vh);
  return {
    x: next.x,
    y: next.y,
    w: Math.max(MIN_SELECTION, next.w),
    h: Math.max(MIN_SELECTION, next.h),
  };
}

export function ScreenshotOverlay() {
  const { tr, locale } = useI18n();
  const [session, setSession] = useState<ScreenshotSessionMeta | null>(null);
  const [quickActions, setQuickActions] = useState<QuickAction[] | undefined>(undefined);
  const [selection, setSelection] = useState<SelectionRect | null>(null);
  const [drag, setDrag] = useState<DragInteraction | null>(null);
  const [text, setText] = useState("");
  const [quickPeek, setQuickPeek] = useState<QuickPeekState | null>(null);
  const [statusMsg, setStatusMsg] = useState<{ tone: "ok" | "error"; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [activeTool, setActiveTool] = useState<AnnotationTool>("none");
  const [annotationColor, setAnnotationColor] = useState<AnnotationColor>(ANNOTATION_COLORS[0].value);
  const [annotations, setAnnotations] = useState<ShotAnnotation[]>([]);
  const [draftAnnotation, setDraftAnnotation] = useState<ShotAnnotation | null>(null);
  const [previewImage, setPreviewImage] = useState<HTMLImageElement | null>(null);
  const [defaultAgent, setDefaultAgent] = useState<AgentProfile | null>(null);
  const [barHeight, setBarHeight] = useState(96);
  const [viewport, setViewport] = useState(() => ({
    w: typeof window !== "undefined" ? window.innerWidth : 1440,
    h: typeof window !== "undefined" ? window.innerHeight : 900,
  }));

  const barRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const peekBodyRef = useRef<HTMLDivElement>(null);
  const mosaicCanvasRef = useRef<HTMLCanvasElement>(null);
  const activeSessionIdRef = useRef<string | null>(null);
  const activeStreamIdRef = useRef<string | null>(null);
  const pendingRecordRef = useRef<{
    streamId: string;
    promise: Promise<{ agentId?: string; assistantMessageId?: string; channelId?: string } | null>;
  } | null>(null);
  const textRef = useRef(text);
  textRef.current = text;
  const cachedCropRef = useRef<{ key: string; base64: string; name: string } | null>(null);
  const cachedBakedRef = useRef<{ key: string; base64: string; name: string } | null>(null);
  const previewKeyRef = useRef<string | null>(null);
  const draftAnnotationRef = useRef<ShotAnnotation | null>(null);
  draftAnnotationRef.current = draftAnnotation;

  const ime = useImeCompositionGuard();
  const mac = navigator.platform.startsWith("Mac");

  const abortQuickPeekStream = useCallback(() => {
    const sid = activeStreamIdRef.current;
    if (!sid) return;
    activeStreamIdRef.current = null;
    void invoke("agent_workspace_rpc", {
      method: "context_quick_abort",
      args: { streamId: sid },
    }).catch(() => {});
  }, []);

  const voice = useVoiceDictation({
    getCurrentText: () => textRef.current,
    onTextChange: (next) => {
      setText(next);
      setStatusMsg(null);
    },
  });
  const stopVoiceRef = useRef<() => void>(() => {});
  stopVoiceRef.current = () => {
    if (voice.listening) voice.stop();
  };

  useEffect(() => {
    if (voice.error) {
      setStatusMsg({ tone: "error", text: voice.error });
    }
  }, [voice.error]);

  const clearSessionState = useCallback(() => {
    abortQuickPeekStream();
    stopVoiceRef.current();
    activeSessionIdRef.current = null;
    cachedCropRef.current = null;
    cachedBakedRef.current = null;
    previewKeyRef.current = null;
    setSession(null);
    setSelection(null);
    setDrag(null);
    setActiveTool("none");
    setAnnotations([]);
    setDraftAnnotation(null);
    setPreviewImage(null);
    setText("");
    setQuickPeek(null);
    setStatusMsg(null);
    setBusy(false);
  }, [abortQuickPeekStream]);

  const dismissOverlay = useCallback((restoreFocus = true) => {
    clearSessionState();
    if (isTauri()) {
      void invoke("screenshot_overlay_dismiss", { restoreFocus }).catch(() => {});
    }
  }, [clearSessionState]);

  const refreshDefaultAgent = useCallback(() => {
    if (!isTauri()) return;
    void invoke<{
      resolvedDefaultAgentId?: string | null;
      agents?: AgentProfile[];
    }>("agent_workspace_rpc", { method: "quick_action_routing_get", args: {} })
      .then((snap) => {
        const list = Array.isArray(snap?.agents) ? snap.agents : [];
        const resolved = snap?.resolvedDefaultAgentId
          ? list.find((a) => a.id === snap.resolvedDefaultAgentId)
          : undefined;
        setDefaultAgent(resolved ?? list[0] ?? null);
      })
      .catch(() => {});
    void invoke<QuickAction[]>("agent_workspace_rpc", { method: "quick_actions_list", args: {} })
      .then((list) => {
        if (Array.isArray(list)) setQuickActions(list);
      })
      .catch(() => {});
  }, []);

  const shotChips = useMemo<QuickChip[]>(() => {
    if (!quickActions) return getDefaultShotChips();
    const matched = selectInlineContextActions(["image"], "", {
      hasImage: true,
      playbooks: quickActions,
      strictBuiltins: true,
    }).filter((a) => a.kind !== "background_task");
    return matched.map((a) => ({
      id: a.id,
      label: a.label,
      actionId: a.playbook?.id ?? a.id,
      kind: "peek" as const,
    }));
  }, [quickActions, locale]);

  const loadSession = useCallback((meta: ScreenshotSessionMeta) => {
    abortQuickPeekStream();
    stopVoiceRef.current();
    activeSessionIdRef.current = meta.id;
    cachedCropRef.current = null;
    cachedBakedRef.current = null;
    previewKeyRef.current = null;
    setSession(meta);
    if (meta.width > 0 && meta.height > 0) {
      setViewport({ w: meta.width, h: meta.height });
    }
    setSelection(null);
    setDrag(null);
    setActiveTool("none");
    setAnnotations([]);
    setDraftAnnotation(null);
    setPreviewImage(null);
    setText("");
    setQuickPeek(null);
    setStatusMsg(null);
    setBusy(false);
    refreshDefaultAgent();
  }, [abortQuickPeekStream, refreshDefaultAgent]);

  useEffect(() => {
    const onResize = () => setViewport({ w: window.innerWidth, h: window.innerHeight });
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  useEffect(() => {
    if (!isTauri()) return;
    let mounted = true;
    if (!document.hidden) {
      refreshDefaultAgent();
    }

    const cleanups: Array<() => void> = [];
    void Promise.all([
      listen<ScreenshotSessionMeta>("screenshot-session-ready", ({ payload }) => {
        if (!mounted || !payload?.id) return;
        void loadSession(payload);
      }),
      listen("screenshot-session-cleared", () => {
        if (!mounted) return;
        clearSessionState();
      }),
      listen<QuickStreamEvent>("quick-stream", ({ payload }) => {
        if (!mounted || !payload?.streamId || payload.streamId !== activeStreamIdRef.current) return;
        const agentPatch = {
          ...(payload.agentId ? { agentId: payload.agentId } : {}),
          ...(payload.agentName ? { agentName: payload.agentName } : {}),
        };
        if (payload.type === "delta" && typeof payload.text === "string") {
          setQuickPeek((prev) => (prev && prev.streamId === payload.streamId
            ? { ...prev, ...agentPatch, status: "streaming", output: payload.text!, copied: false }
            : prev));
          requestAnimationFrame(() => {
            const el = peekBodyRef.current;
            if (el && el.scrollHeight - el.scrollTop - el.clientHeight < 96) {
              el.scrollTop = el.scrollHeight;
            }
          });
        } else if (payload.type === "done" && typeof payload.text === "string") {
          activeStreamIdRef.current = null;
          setQuickPeek((prev) => (prev && prev.streamId === payload.streamId
            ? {
                ...prev,
                ...agentPatch,
                ...(payload.assistantMessageId ? { registeredMessageId: payload.assistantMessageId } : {}),
                ...(payload.channelId ? { registeredChannelId: payload.channelId } : {}),
                status: "done",
                output: payload.text!.trim() || prev.output || globalTr("未生成可用内容。", "No usable content generated."),
              }
            : prev));
        } else if (payload.type === "aborted") {
          activeStreamIdRef.current = null;
          setQuickPeek((prev) => (prev && prev.streamId === payload.streamId
            ? { ...prev, ...agentPatch, status: "done", output: prev.output || globalTr("已停止生成。", "Generation stopped.") }
            : prev));
        } else if (payload.type === "error") {
          activeStreamIdRef.current = null;
          setQuickPeek((prev) => (prev && prev.streamId === payload.streamId
            ? { ...prev, ...agentPatch, status: "error", output: payload.error || globalTr("处理失败，请检查承接伙伴的执行引擎。", "Processing failed. Please check the assigned Partner's runtime.") }
            : prev));
        }
      }),
    ]).then((unsubs) => {
      if (!mounted) {
        unsubs.forEach((fn) => fn());
        return;
      }
      cleanups.push(...unsubs);
    });

    // Recover any session emitted before initial mount completed.
    void invoke<ScreenshotSessionMeta | null>("screenshot_overlay_session")
      .then((pending) => {
        if (mounted && pending?.id && activeSessionIdRef.current !== pending.id) {
          void loadSession(pending);
        }
      })
      .catch(() => {});

    return () => {
      mounted = false;
      cleanups.forEach((fn) => fn());
    };
  }, [clearSessionState, loadSession, refreshDefaultAgent]);

  // Measure floating bar height so anchoring stays pixel-exact even as Quick Peek streams.
  useLayoutEffect(() => {
    const el = barRef.current;
    if (!el) return;
    const update = () => {
      const next = Math.ceil(el.getBoundingClientRect().height);
      if (next > 0) setBarHeight(next);
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(el);
    return () => observer.disconnect();
  }, [selection !== null, quickPeek !== null]);

  const cropRawSelectionPng = useCallback(async (copyToClipboard = false): Promise<{ base64: string; name: string } | null> => {
    if (!session || !selection || selection.w < MIN_SELECTION || selection.h < MIN_SELECTION) {
      return null;
    }
    const key = `${session.id}:${selection.x.toFixed(1)},${selection.y.toFixed(1)},${selection.w.toFixed(1)},${selection.h.toFixed(1)}`;
    if (cachedCropRef.current?.key === key) {
      if (copyToClipboard) {
        await invoke("screenshot_overlay_copy_region", {
          sessionId: session.id,
          x: selection.x,
          y: selection.y,
          width: selection.w,
          height: selection.h,
        });
      }
      return { base64: cachedCropRef.current.base64, name: cachedCropRef.current.name };
    }
    try {
      const result = await invoke<{ base64: string; name: string }>("screenshot_overlay_crop", {
        sessionId: session.id,
        x: selection.x,
        y: selection.y,
        width: selection.w,
        height: selection.h,
        copyToClipboard,
      });
      cachedCropRef.current = { key, base64: result.base64, name: result.name };
      return result;
    } catch (failure) {
      if (copyToClipboard) throw failure;
      return null;
    }
  }, [selection, session]);

  const getFinalSelectionPng = useCallback(async (copyToClipboard = false): Promise<{ base64: string; name: string } | null> => {
    if (!session || !selection || selection.w < MIN_SELECTION || selection.h < MIN_SELECTION) {
      return null;
    }
    if (annotations.length === 0) {
      return cropRawSelectionPng(copyToClipboard);
    }
    const raw = await cropRawSelectionPng(false);
    if (!raw) return null;

    const selKey = `${session.id}:${selection.x.toFixed(1)},${selection.y.toFixed(1)},${selection.w.toFixed(1)},${selection.h.toFixed(1)}`;
    const bakedKey = `${selKey}#${annotationsSignature(annotations)}`;
    let bakedBase64: string;
    if (cachedBakedRef.current?.key === bakedKey) {
      bakedBase64 = cachedBakedRef.current.base64;
    } else {
      bakedBase64 = await bakeAnnotatedScreenshotPng(raw.base64, annotations);
      cachedBakedRef.current = { key: bakedKey, base64: bakedBase64, name: raw.name };
    }
    if (copyToClipboard) {
      await invoke("copy_image_base64", { base64: bakedBase64 });
    }
    return { base64: bakedBase64, name: raw.name };
  }, [annotations, cropRawSelectionPng, selection, session]);

  const selectionKey = useMemo(() => {
    if (!session || !selection || selection.w < MIN_SELECTION || selection.h < MIN_SELECTION) {
      return null;
    }
    return `${session.id}:${selection.x.toFixed(1)},${selection.y.toFixed(1)},${selection.w.toFixed(1)},${selection.h.toFixed(1)}`;
  }, [selection, session]);

  const hasMosaicPreviewNeeded = useMemo(() => {
    return (
      activeTool === "mosaic"
      || draftAnnotation?.kind === "mosaic"
      || annotations.some((a) => a.kind === "mosaic")
    );
  }, [activeTool, annotations, draftAnnotation]);

  // Lazily decode the cropped selection PNG so live privacy mosaic renders true pixelated pixels.
  useEffect(() => {
    if (!selectionKey || !hasMosaicPreviewNeeded) return;
    if (drag && drag.kind !== "annotate") return;
    if (previewKeyRef.current === selectionKey && previewImage) return;

    let cancelled = false;
    previewKeyRef.current = selectionKey;
    void cropRawSelectionPng(false)
      .then((raw) => (raw ? loadPngBase64Image(raw.base64) : null))
      .then((img) => {
        if (!cancelled && previewKeyRef.current === selectionKey) {
          setPreviewImage(img);
        }
      })
      .catch(() => {
        if (!cancelled && previewKeyRef.current === selectionKey) {
          previewKeyRef.current = null;
        }
      });
    return () => {
      cancelled = true;
    };
  }, [cropRawSelectionPng, drag, hasMosaicPreviewNeeded, previewImage, selectionKey]);

  // Repaint the transparent live mosaic overlay canvas whenever mosaic blocks change.
  useEffect(() => {
    const canvas = mosaicCanvasRef.current;
    if (!canvas || !selection) return;
    const allMosaics = [
      ...annotations,
      ...(draftAnnotation ? [draftAnnotation] : []),
    ].filter((ann): ann is Extract<ShotAnnotation, { kind: "mosaic" }> => ann.kind === "mosaic");

    if (allMosaics.length === 0 || !previewImage) {
      const ctx = canvas.getContext("2d");
      if (ctx) ctx.clearRect(0, 0, canvas.width, canvas.height);
      return;
    }
    renderMosaicPreviewCanvas(canvas, previewImage, allMosaics, selection.w, selection.h);
  }, [annotations, draftAnnotation, previewImage, selection]);

  const undoAnnotation = useCallback(() => {
    setAnnotations((prev) => (prev.length > 0 ? prev.slice(0, -1) : prev));
  }, []);

  const toggleAnnotationTool = useCallback((tool: Exclude<AnnotationTool, "none">) => {
    setStatusMsg(null);
    setActiveTool((prev) => (prev === tool ? "none" : tool));
    if (document.activeElement === inputRef.current) {
      inputRef.current?.blur();
    }
  }, []);

  const copySelection = useCallback(async (close: boolean) => {
    if (busy || !session || !selection || selection.w < MIN_SELECTION || selection.h < MIN_SELECTION) return;
    setBusy(true);
    setStatusMsg(null);
    try {
      if (annotations.length === 0) {
        await invoke("screenshot_overlay_copy_region", {
          sessionId: session.id,
          x: selection.x,
          y: selection.y,
          width: selection.w,
          height: selection.h,
        });
      } else if (!await getFinalSelectionPng(true)) {
        throw new Error(tr("复制标注截图失败。", "Failed to copy annotated screenshot."));
      }
      if (close) {
        dismissOverlay(true);
      } else {
        setBusy(false);
        setQuickPeek((prev) => prev ? { ...prev, copiedImage: true } : null);
      }
    } catch (failure) {
      setBusy(false);
      setQuickPeek((prev) => prev ? { ...prev, copiedImage: false } : null);
      setStatusMsg({
        tone: "error",
        text: typeof failure === "string" ? failure : tr("复制截图失败，请重试。", "Could not copy the screenshot. Try again."),
      });
    }
  }, [annotations.length, busy, dismissOverlay, getFinalSelectionPng, selection, session, tr]);

  const copySelectionAndClose = useCallback(() => copySelection(true), [copySelection]);

  const pinSelectionToScreen = useCallback(async () => {
    if (busy || !session || !selection || selection.w < MIN_SELECTION || selection.h < MIN_SELECTION) return;
    setBusy(true);
    try {
      const shot = await getFinalSelectionPng(false);
      if (!shot) {
        setBusy(false);
        return;
      }
      await invoke("open_pinned_screenshot", {
        launch: {
          imageBase64: shot.base64,
          width: Math.round(selection.w),
          height: Math.round(selection.h),
          x: Math.round(selection.x),
          y: Math.round(selection.y),
          name: shot.name,
        },
      });
      dismissOverlay(true);
    } catch (failure) {
      setBusy(false);
      setStatusMsg({
        tone: "error",
        text: typeof failure === "string" ? failure : tr("创建屏幕贴图失败。", "Failed to pin screenshot to screen."),
      });
    }
  }, [busy, dismissOverlay, getFinalSelectionPng, selection, session, tr]);

  const saveSelectionPng = useCallback(async () => {
    if (busy || !session || !selection || selection.w < MIN_SELECTION || selection.h < MIN_SELECTION) return;
    setBusy(true);
    try {
      const shot = await getFinalSelectionPng(false);
      if (!shot) {
        setBusy(false);
        return;
      }
      const saved = await invoke<boolean>("tool_save_file", {
        suggestedName: shot.name,
        base64: shot.base64,
      });
      setBusy(false);
      if (saved) {
        setStatusMsg({ tone: "ok", text: tr("已保存 PNG", "Saved PNG") });
        window.setTimeout(() => dismissOverlay(true), 450);
      }
    } catch (failure) {
      setBusy(false);
      setStatusMsg({
        tone: "error",
        text: typeof failure === "string" ? failure : tr("保存截图失败。", "Failed to save screenshot."),
      });
    }
  }, [busy, dismissOverlay, getFinalSelectionPng, selection, session, tr]);

  const runQuickPeek = useCallback(async (opts: {
    title: string;
    actionId: string;
    prompt: string;
    isFollowUp?: boolean;
    forceAi?: boolean;
  }) => {
    // A busy clipboard must not prevent asking about the captured image.
    let copyError = "";
    const cropped = await getFinalSelectionPng(true).catch(() => {
      copyError = tr("未能复制截图，可在回答下方重试。", "Could not copy the image. Retry below the answer.");
      return getFinalSelectionPng(false).catch(() => null);
    });
    if (!cropped) {
      setStatusMsg({ tone: "error", text: tr("获取截图失败，请重试。", "Could not capture the image. Try again.") });
      return;
    }
    abortQuickPeekStream();

    const streamId = crypto.randomUUID();
    const prevPeek = opts.isFollowUp ? quickPeek : null;
    const nextHistory = prevPeek && prevPeek.output.trim()
      ? [...prevPeek.history, { role: "assistant" as const, content: prevPeek.output.trim() }]
      : [];

    activeStreamIdRef.current = streamId;
    setStatusMsg(copyError ? { tone: "error", text: copyError } : null);
    setQuickPeek({
      streamId,
      title: opts.title,
      actionId: opts.actionId,
      prompt: prevPeek ? prevPeek.prompt : opts.prompt,
      displayPrompt: opts.prompt.trim() || opts.title,
      status: "running",
      output: "",
      history: nextHistory,
    });
    setText("");

    // 0-Token on-device Vision OCR fast path for pure text extraction on macOS.
    // Falls back silently to the AI vision engine if unsupported, empty, or user clicks "AI 精修".
    if (!opts.isFollowUp && !opts.forceAi && opts.actionId === "ocr_image" && !opts.prompt.trim()) {
      const localOcr = await invoke<{ supported: boolean; text: string }>("quick_ocr_image", {
        base64: cropped.base64,
      }).catch(() => null);
      if (activeStreamIdRef.current !== streamId) return;
      if (localOcr?.supported && localOcr.text.trim()) {
        const ocrText = localOcr.text.trim();
        activeStreamIdRef.current = null;
        setQuickPeek((prev) => (prev && prev.streamId === streamId
          ? {
              ...prev,
              agentName: tr("本机识别", "On-device OCR"),
              status: "done",
              output: ocrText,
              usedLocalOcr: true,
            }
          : prev));
        const recordPromise = invoke<{
          recorded?: boolean;
          agentId?: string;
          assistantMessageId?: string;
          channelId?: string;
        }>("agent_workspace_rpc", {
          method: "context_quick_record",
          args: {
            actionId: "ocr_image",
            actionLabel: opts.title,
            result: ocrText,
            runtimeKind: "local_ocr",
            images: [{ name: cropped.name, mime: "image/png", base64: cropped.base64 }],
          },
        })
          .then((rec) => {
            if (!rec?.assistantMessageId) return null;
            setQuickPeek((prev) => (prev && prev.streamId === streamId
              ? {
                  ...prev,
                  ...(rec.agentId ? { agentId: rec.agentId } : {}),
                  registeredMessageId: rec.assistantMessageId,
                  ...(rec.channelId ? { registeredChannelId: rec.channelId } : {}),
                }
              : prev));
            return rec;
          })
          .catch(() => null)
          .finally(() => {
            if (pendingRecordRef.current?.streamId === streamId) {
              pendingRecordRef.current = null;
            }
          });
        pendingRecordRef.current = { streamId, promise: recordPromise };
        return;
      }
    }

    let prevRegisteredMessageId = prevPeek?.registeredMessageId;
    let prevAgentId = prevPeek?.agentId;
    if (prevPeek && !prevRegisteredMessageId && pendingRecordRef.current?.streamId === prevPeek.streamId) {
      const settled = await pendingRecordRef.current.promise.catch(() => null);
      if (activeStreamIdRef.current !== streamId) return;
      if (settled?.assistantMessageId) prevRegisteredMessageId = settled.assistantMessageId;
      if (!prevAgentId && settled?.agentId) prevAgentId = settled.agentId;
    }

    try {
      const res = await invoke<{
        result: string;
        aborted?: boolean;
        agentId?: string;
        agentName?: string;
        assistantMessageId?: string;
        channelId?: string;
      }>("agent_workspace_rpc", {
        method: "context_quick_run",
        args: {
          streamId,
          actionId: opts.actionId,
          actionLabel: opts.title,
          ...(prevAgentId ? { agentId: prevAgentId } : {}),
          ...(prevPeek
            ? {
                text: prevPeek.prompt || tr("请处理这张截图。", "Please process this screenshot."),
                followUp: {
                  previousOutput: prevPeek.output,
                  instruction: opts.prompt,
                  history: nextHistory,
                  ...(prevRegisteredMessageId ? { replyToMessageId: prevRegisteredMessageId } : {}),
                },
              }
            : {
                ...(opts.prompt ? { text: opts.prompt } : {}),
              }),
          images: [{ name: cropped.name, mime: "image/png", base64: cropped.base64 }],
        },
      });
      if (activeStreamIdRef.current === streamId) activeStreamIdRef.current = null;
      if (res?.aborted) return;
      setQuickPeek((prev) => (prev && prev.streamId === streamId
        ? {
            ...prev,
            ...(res?.agentId ? { agentId: res.agentId } : {}),
            ...(res?.agentName ? { agentName: res.agentName } : {}),
            ...(res?.assistantMessageId ? { registeredMessageId: res.assistantMessageId } : {}),
            ...(res?.channelId ? { registeredChannelId: res.channelId } : {}),
            status: "done",
            output: res?.result?.trim() || prev.output || tr("未生成可用内容。", "No usable content generated."),
            history: opts.isFollowUp
              ? [...nextHistory, { role: "user", content: opts.prompt }]
              : prev.history,
          }
        : prev));
    } catch (failure) {
      if (activeStreamIdRef.current === streamId) activeStreamIdRef.current = null;
      setQuickPeek((prev) => (prev && prev.streamId === streamId
        ? {
            ...prev,
            status: "error",
            output: typeof failure === "string" ? failure : tr("快答失败，请检查承接伙伴的执行引擎配置。", "Quick answer failed. Please check the assigned Partner's runtime configuration."),
          }
        : prev));
    }
  }, [abortQuickPeekStream, getFinalSelectionPng, quickPeek, tr]);

  const handoffToDesk = useCallback(async () => {
    abortQuickPeekStream();
    const typed = text.trim();
    let registeredMessageId = quickPeek?.registeredMessageId;
    let registeredChannelId = quickPeek?.registeredChannelId;
    let agentId = quickPeek?.agentId;
    if (quickPeek && !registeredMessageId && pendingRecordRef.current?.streamId === quickPeek.streamId) {
      const settled = await pendingRecordRef.current.promise.catch(() => null);
      if (settled?.assistantMessageId) registeredMessageId = settled.assistantMessageId;
      if (settled?.channelId) registeredChannelId = settled.channelId;
      if (!agentId && settled?.agentId) agentId = settled.agentId;
    }
    if (quickPeek && registeredMessageId && registeredChannelId) {
      const excerpt = quickPeek.output.trim().replace(/\s+/g, " ").slice(0, 240);
      try {
        await invoke("agent_workspace_open", {
          target: {
            section: "chat",
            channelId: registeredChannelId,
            ...(agentId ? { agentId } : {}),
            replyTo: {
              id: registeredMessageId,
              role: "assistant",
              excerpt: excerpt || quickPeek.title,
            },
            ...(typed ? { draftText: typed, sendImmediately: false } : {}),
          },
        });
        dismissOverlay(false);
      } catch (failure) {
        setStatusMsg({
          tone: "error",
          text: typeof failure === "string" ? failure : tr("打开指挥台失败。", "Failed to open Workspace."),
        });
      }
      return;
    }
    const cropped = await getFinalSelectionPng(false);
    if (!cropped) return;
    const draft = quickPeek
      ? [
          quickPeek.displayPrompt ? tr("问题：{prompt}", "Question: {prompt}", { prompt: quickPeek.displayPrompt }) : "",
          quickPeek.output ? tr("初步结果：\n{output}", "Initial result:\n{output}", { output: quickPeek.output }) : "",
          typed
            ? tr("进一步需求：{typed}", "Follow-up request: {typed}", { typed })
            : tr("请基于这张截图和初步结果继续深入协助我。", "Please continue helping me in depth based on this screenshot and the initial result."),
        ].filter(Boolean).join("\n\n")
      : (typed || tr("请查看这张截图并协助处理。", "Please review this screenshot and help handle it."));
    try {
      await invoke("agent_workspace_open", {
        target: {
          section: "chat",
          draftText: draft,
          sendImmediately: !quickPeek && Boolean(typed),
          attachments: [
            {
              id: `shot-${Date.now()}`,
              name: cropped.name,
              type: "image/png",
              base64: cropped.base64,
            },
          ],
        },
      });
      dismissOverlay(false);
    } catch (failure) {
      setStatusMsg({
        tone: "error",
        text: typeof failure === "string" ? failure : tr("打开指挥台失败。", "Failed to open Workspace."),
      });
    }
  }, [abortQuickPeekStream, getFinalSelectionPng, dismissOverlay, quickPeek, text, tr]);

  const dispatchShotAsTask = useCallback(async () => {
    const cropped = await getFinalSelectionPng(false);
    if (!cropped || busy) return;
    abortQuickPeekStream();
    setBusy(true);
    const typed = text.trim();
    const body = quickPeek
      ? [
          quickPeek.displayPrompt ? tr("问题：{prompt}", "Question: {prompt}", { prompt: quickPeek.displayPrompt }) : "",
          quickPeek.output ? tr("初步结果：\n{output}", "Initial result:\n{output}", { output: quickPeek.output }) : "",
          typed
            ? tr("进一步要求：{typed}", "Follow-up requirements: {typed}", { typed })
            : tr("请基于这张截图与初步结果继续推进并交付完整结论。", "Please continue based on this screenshot and initial result and deliver a complete conclusion."),
        ].filter(Boolean).join("\n\n")
      : (typed || tr("请处理这张截图并交付完整结论。", "Please process this screenshot and deliver a complete conclusion."));
    try {
      await invoke("agent_workspace_rpc", {
        method: "matter_create",
        args: {
          requestId: crypto.randomUUID(),
          title: (typed || quickPeek?.displayPrompt || tr("处理截图", "Process Screenshot")).slice(0, 48),
          autoTitle: true,
          text: body,
          ...(quickPeek?.agentId ? { ownerAgentId: quickPeek.agentId } : {}),
          attachments: [
            {
              name: cropped.name,
              mime: "image/png",
              sizeBytes: Math.round((cropped.base64.length * 3) / 4),
              base64: cropped.base64,
            },
          ],
        },
      });
      setStatusMsg({ tone: "ok", text: tr("已派发为后台任务", "Dispatched as background task") });
      window.setTimeout(() => dismissOverlay(true), 600);
    } catch (failure) {
      setBusy(false);
      setStatusMsg({
        tone: "error",
        text: typeof failure === "string" ? failure : tr("派发后台任务失败。", "Failed to dispatch background task."),
      });
    }
  }, [abortQuickPeekStream, busy, getFinalSelectionPng, dismissOverlay, quickPeek, text, tr]);

  const triggerChip = useCallback(async (chip: QuickChip) => {
    if (busy) return;
    await runQuickPeek({
      title: chip.label,
      actionId: chip.actionId,
      prompt: text.trim(),
    });
  }, [busy, runQuickPeek, text]);

  const selectionRef = useRef(selection);
  selectionRef.current = selection;

  // Global mouse move/up while dragging, moving, resizing selection, or drawing annotations.
  useEffect(() => {
    if (!drag) return;
    let rafId = 0;
    let lastClientX = 0;
    let lastClientY = 0;
    const applyMove = () => {
      rafId = 0;
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const currentSelection = selectionRef.current;
      if (drag.kind === "create") {
        setSelection(normalizeRect(drag.startX, drag.startY, lastClientX, lastClientY, vw, vh));
      } else if (drag.kind === "move") {
        const dx = lastClientX - drag.startX;
        const dy = lastClientY - drag.startY;
        const nx = clamp(drag.origin.x + dx, 0, Math.max(0, vw - drag.origin.w));
        const ny = clamp(drag.origin.y + dy, 0, Math.max(0, vh - drag.origin.h));
        setSelection({ x: nx, y: ny, w: drag.origin.w, h: drag.origin.h });
      } else if (drag.kind === "resize") {
        const dx = lastClientX - drag.startX;
        const dy = lastClientY - drag.startY;
        setSelection(resizeRect(drag.origin, drag.dir, dx, dy, vw, vh));
      } else if (drag.kind === "annotate" && currentSelection && currentSelection.w > 0 && currentSelection.h > 0) {
        const endX = clampUnit((lastClientX - currentSelection.x) / currentSelection.w);
        const endY = clampUnit((lastClientY - currentSelection.y) / currentSelection.h);
        if (drag.tool === "arrow") {
          setDraftAnnotation({
            id: "draft",
            kind: "arrow",
            x1: drag.startX,
            y1: drag.startY,
            x2: endX,
            y2: endY,
            color: drag.color,
          });
        } else {
          const box = normalizeUnitBox(drag.startX, drag.startY, endX, endY);
          if (drag.tool === "rect") {
            setDraftAnnotation({ id: "draft", kind: "rect", ...box, color: drag.color });
          } else {
            setDraftAnnotation({ id: "draft", kind: "mosaic", ...box });
          }
        }
      }
    };
    const onMove = (event: MouseEvent) => {
      lastClientX = event.clientX;
      lastClientY = event.clientY;
      if (rafId === 0) {
        rafId = requestAnimationFrame(applyMove);
      }
    };
    const onUp = () => {
      if (rafId !== 0) {
        cancelAnimationFrame(rafId);
        applyMove();
      }
      const currentSelection = selectionRef.current;
      if (drag.kind === "annotate") {
        const currentDraft = draftAnnotationRef.current;
        setDraftAnnotation(null);
        setDrag(null);
        if (currentDraft && currentSelection && isMeaningfulAnnotation(currentDraft, currentSelection.w, currentSelection.h)) {
          setAnnotations((prev) => [...prev, { ...currentDraft, id: crypto.randomUUID() }]);
        }
        return;
      }
      if (drag.kind === "move" || drag.kind === "resize") {
        previewKeyRef.current = null;
        setPreviewImage(null);
      }
      setDrag(null);
      setSelection((prev) => {
        if (!prev || prev.w < MIN_SELECTION || prev.h < MIN_SELECTION) {
          return null;
        }
        return prev;
      });
      requestAnimationFrame(() => {
        inputRef.current?.focus({ preventScroll: true });
      });
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
    return () => {
      if (rafId !== 0) cancelAnimationFrame(rafId);
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
  }, [drag]);

  // Keyboard shortcuts (annotation/pin + Keyline AI shortcuts).
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || ime.isComposing(event)) return;
      const mod = mac ? event.metaKey : event.ctrlKey;
      const inputFocused = document.activeElement === inputRef.current;

      if (event.key === "Escape") {
        event.preventDefault();
        if (quickPeek) {
          abortQuickPeekStream();
          setQuickPeek(null);
          requestAnimationFrame(() => inputRef.current?.focus({ preventScroll: true }));
          return;
        }
        if (activeTool !== "none") {
          setActiveTool("none");
          return;
        }
        dismissOverlay(true);
        return;
      }

      if (mod && !event.shiftKey && event.key.toLowerCase() === "z" && annotations.length > 0) {
        if (!inputFocused || !textRef.current) {
          event.preventDefault();
          undoAnnotation();
          return;
        }
      }

      if (mod && event.key.toLowerCase() === "s" && selection) {
        event.preventDefault();
        void saveSelectionPng();
        return;
      }

      if (mod && event.key.toLowerCase() === "a") {
        if (!inputFocused || !textRef.current) {
          event.preventDefault();
          setAnnotations([]);
          setDraftAnnotation(null);
          setActiveTool("none");
          previewKeyRef.current = null;
          setPreviewImage(null);
          setSelection({ x: 0, y: 0, w: window.innerWidth, h: window.innerHeight });
          requestAnimationFrame(() => inputRef.current?.focus({ preventScroll: true }));
        }
        return;
      }

      if (mod && event.key.toLowerCase() === "c" && selection) {
        const selText = window.getSelection()?.toString() ?? "";
        const inputEl = inputRef.current;
        const hasInputSelection = Boolean(
          inputEl
          && document.activeElement === inputEl
          && inputEl.selectionStart !== null
          && inputEl.selectionEnd !== null
          && inputEl.selectionEnd > inputEl.selectionStart,
        );
        if (!selText && !hasInputSelection) {
          event.preventDefault();
          void copySelectionAndClose();
        }
        return;
      }

      if (mod && event.key === "Enter" && selection) {
        event.preventDefault();
        void handoffToDesk();
        return;
      }

      if (mod && !event.shiftKey && !event.altKey && selection && !quickPeek) {
        const num = Number(event.key);
        if (num >= 1 && num <= shotChips.length) {
          event.preventDefault();
          void triggerChip(shotChips[num - 1]!);
          return;
        }
      }

      if (!mod && !event.altKey && !event.shiftKey && !inputFocused && selection && !quickPeek) {
        const lower = event.key.toLowerCase();
        if (lower === "r") {
          event.preventDefault();
          toggleAnnotationTool("rect");
          return;
        }
        if (lower === "a") {
          event.preventDefault();
          toggleAnnotationTool("arrow");
          return;
        }
        if (lower === "m") {
          event.preventDefault();
          toggleAnnotationTool("mosaic");
          return;
        }
        if (lower === "p") {
          event.preventDefault();
          void pinSelectionToScreen();
          return;
        }
      }

      if (event.key === "Enter" && selection && !quickPeek && !inputFocused) {
        event.preventDefault();
        void copySelectionAndClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    abortQuickPeekStream,
    activeTool,
    annotations.length,
    copySelectionAndClose,
    dismissOverlay,
    handoffToDesk,
    ime,
    mac,
    pinSelectionToScreen,
    quickPeek,
    saveSelectionPng,
    selection,
    shotChips,
    toggleAnnotationTool,
    triggerChip,
    undoAnnotation,
  ]);

  const handleStageMouseDown = (event: ReactMouseEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    if (barRef.current && barRef.current.contains(event.target as Node)) return;
    // When Quick Peek is open or user is actively annotating, avoid wiping selection on dim-area click.
    if (quickPeek || activeTool !== "none") return;
    event.preventDefault();
    setStatusMsg(null);
    setAnnotations([]);
    setDraftAnnotation(null);
    previewKeyRef.current = null;
    setPreviewImage(null);
    const startX = event.clientX;
    const startY = event.clientY;
    setSelection({ x: startX, y: startY, w: 0, h: 0 });
    setDrag({ kind: "create", startX, startY });
  };

  const handleSelectionMouseDown = (event: ReactMouseEvent<HTMLDivElement>) => {
    if (event.button !== 0 || !selection) return;
    event.stopPropagation();
    event.preventDefault();
    if (activeTool !== "none" && selection.w > 0 && selection.h > 0) {
      const startX = clampUnit((event.clientX - selection.x) / selection.w);
      const startY = clampUnit((event.clientY - selection.y) / selection.h);
      setDrag({
        kind: "annotate",
        tool: activeTool,
        startX,
        startY,
        color: annotationColor,
      });
      return;
    }
    setDrag({
      kind: "move",
      startX: event.clientX,
      startY: event.clientY,
      origin: selection,
    });
  };

  const handleResizeMouseDown = (dir: HandleDir, event: ReactMouseEvent<HTMLDivElement>) => {
    if (event.button !== 0 || !selection) return;
    event.stopPropagation();
    event.preventDefault();
    setDrag({
      kind: "resize",
      dir,
      startX: event.clientX,
      startY: event.clientY,
      origin: selection,
    });
  };

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (!selection || busy) return;
    const trimmed = text.trim();
    if (!trimmed) {
      if (!quickPeek) {
        void copySelectionAndClose();
      }
      return;
    }
    const isFollowUp = Boolean(quickPeek && quickPeek.status === "done");
    void runQuickPeek({
      title: isFollowUp ? quickPeek!.title : tr("截屏闪派", "Screenshot Quick Dispatch"),
      actionId: isFollowUp ? quickPeek!.actionId : "quick_peek",
      prompt: trimmed,
      isFollowUp,
    });
  };

  const handleInputKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || ime.isComposing(event)) return;
    if (event.key === "Enter" && !(mac ? event.metaKey : event.ctrlKey)) {
      event.preventDefault();
      const trimmed = text.trim();
      if (!trimmed) {
        if (!quickPeek) void copySelectionAndClose();
        return;
      }
      const isFollowUp = Boolean(quickPeek && quickPeek.status === "done");
      void runQuickPeek({
        title: isFollowUp ? quickPeek!.title : tr("截屏闪派", "Screenshot Quick Dispatch"),
        actionId: isFollowUp ? quickPeek!.actionId : "quick_peek",
        prompt: trimmed,
        isFollowUp,
      });
    }
  };

  const hasValidSelection = Boolean(selection && selection.w >= MIN_SELECTION && selection.h >= MIN_SELECTION);
  const showToolbar = hasValidSelection && drag?.kind !== "create";

  const barLayout = useMemo(() => {
    if (!selection) {
      return { left: 12, top: 12, width: 588, peekMaxHeight: 280, colorPopoverPlacement: "down" as const };
    }
    const vw = viewport.w;
    const vh = viewport.h;
    const gap = 10;
    const margin = 12;
    const targetW = quickPeek ? 616 : 588;
    const width = Math.min(targetW, Math.max(320, vw - margin * 2));
    const left = clamp(selection.x + (selection.w - width) / 2, margin, Math.max(margin, vw - width - margin));

    const spaceBelow = vh - (selection.y + selection.h + gap) - margin;
    const spaceAbove = selection.y - gap - margin;
    const effectiveH = Math.min(barHeight, vh - margin * 2);

    let top: number;
    let availableForPeek: number;
    if (spaceBelow >= effectiveH) {
      top = selection.y + selection.h + gap;
      availableForPeek = spaceBelow;
    } else if (spaceAbove >= effectiveH) {
      top = selection.y - gap - effectiveH;
      availableForPeek = spaceAbove;
    } else if (spaceBelow >= spaceAbove && spaceBelow >= 140) {
      top = Math.min(selection.y + selection.h + gap, vh - margin - effectiveH);
      availableForPeek = Math.max(spaceBelow, vh - margin * 2);
    } else {
      top = clamp(selection.y + selection.h - gap - effectiveH, margin, Math.max(margin, vh - margin - effectiveH));
      availableForPeek = vh - margin * 2;
    }

    const clampedTop = Math.round(clamp(top, margin, Math.max(margin, vh - margin - effectiveH)));
    const peekMaxHeight = clamp(Math.floor(availableForPeek - 108), 140, 380);
    const colorPopoverPlacement = clampedTop + effectiveH + 48 <= vh - 8 ? ("down" as const) : ("up" as const);
    return { left: Math.round(left), top: clampedTop, width: Math.round(width), peekMaxHeight, colorPopoverPlacement };
  }, [barHeight, quickPeek, selection, viewport.h, viewport.w]);

  const visibleAnnotations = useMemo(() => {
    return draftAnnotation ? [...annotations, draftAnnotation] : annotations;
  }, [annotations, draftAnnotation]);

  const activeToolHint = useMemo(() => {
    if (activeTool === "rect") return tr("框选标注 · Esc 退出", "Rectangle · Esc to exit");
    if (activeTool === "arrow") return tr("箭头标注 · Esc 退出", "Arrow · Esc to exit");
    if (activeTool === "mosaic") return tr("马赛克打码 · 不泄露原图", "Mosaic Blur · Original pixels erased");
    return null;
  }, [activeTool, tr]);

  const sizeBadgePos = useMemo(() => {
    if (!selection) return { left: 0, top: 0 };
    const top = selection.y >= 32 ? selection.y - 28 : selection.y + 8;
    const estimatedWidth = activeToolHint ? 270 : 110;
    const left = clamp(selection.x, 8, Math.max(8, viewport.w - estimatedWidth));
    return { left: Math.round(left), top: Math.round(top) };
  }, [activeToolHint, selection, viewport.w]);

  if (!session) {
    return null;
  }

  return (
    <div
      className="shot-stage"
      onMouseDown={handleStageMouseDown}
      onContextMenu={(event) => {
        event.preventDefault();
        dismissOverlay(true);
      }}
    >
      {session.backdropBase64 && (
        <img
          src={`data:image/png;base64,${session.backdropBase64}`}
          alt=""
          draggable={false}
          aria-hidden="true"
          style={{
            position: "fixed",
            inset: 0,
            width: "100%",
            height: "100%",
            objectFit: "fill",
            pointerEvents: "none",
            userSelect: "none",
            zIndex: 0,
          }}
        />
      )}
      {!selection && (
        <>
          <div className="shot-initial-mask" aria-hidden="true" />
          <div className="shot-guide-pill" aria-hidden="true">
            {tr(
              "拖拽框选区域 · {shortcut} 全屏 · Esc 取消",
              "Drag to select area · {shortcut} Full screen · Esc to cancel",
              { shortcut: mac ? "⌘A" : "Ctrl+A" },
            )}
          </div>
        </>
      )}

      {selection && (
        <>
          <div
            className="shot-selection"
            data-dragging={drag?.kind === "create" || undefined}
            data-annotating={activeTool !== "none" ? activeTool : undefined}
            style={{
              left: `${selection.x}px`,
              top: `${selection.y}px`,
              width: `${selection.w}px`,
              height: `${selection.h}px`,
            }}
            onMouseDown={handleSelectionMouseDown}
            onDoubleClick={(event) => {
              event.stopPropagation();
              if (hasValidSelection && activeTool === "none") void copySelectionAndClose();
            }}
          >
            <canvas
              ref={mosaicCanvasRef}
              className="shot-mosaic-canvas"
              aria-hidden="true"
            />

            {visibleAnnotations.length > 0 && selection.w > 0 && selection.h > 0 && (
              <svg
                className="shot-annotation-svg"
                viewBox={`0 0 ${selection.w} ${selection.h}`}
                width={selection.w}
                height={selection.h}
                aria-hidden="true"
              >
                {visibleAnnotations.map((ann) => {
                  if (ann.kind === "mosaic") {
                    if (previewImage) return null;
                    return (
                      <rect
                        key={ann.id}
                        x={ann.x * selection.w}
                        y={ann.y * selection.h}
                        width={ann.w * selection.w}
                        height={ann.h * selection.h}
                        rx={2}
                        fill="rgba(24, 24, 27, 0.55)"
                        stroke="rgba(255, 255, 255, 0.5)"
                        strokeWidth={1}
                        strokeDasharray="4 3"
                      />
                    );
                  }
                  if (ann.kind === "rect") {
                    return (
                      <rect
                        key={ann.id}
                        x={ann.x * selection.w}
                        y={ann.y * selection.h}
                        width={ann.w * selection.w}
                        height={ann.h * selection.h}
                        rx={4}
                        fill="none"
                        stroke={ann.color}
                        strokeWidth={2.5}
                        className="shot-annotation-shape"
                      />
                    );
                  }
                  const x1 = ann.x1 * selection.w;
                  const y1 = ann.y1 * selection.h;
                  const x2 = ann.x2 * selection.w;
                  const y2 = ann.y2 * selection.h;
                  const geom = computeArrowGeometry(x1, y1, x2, y2, 13, 10);
                  return (
                    <g key={ann.id} className="shot-annotation-shape">
                      <line
                        x1={x1}
                        y1={y1}
                        x2={geom.shaftEndX}
                        y2={geom.shaftEndY}
                        stroke={ann.color}
                        strokeWidth={2.8}
                        strokeLinecap="round"
                      />
                      <polygon
                        points={`${geom.tipX},${geom.tipY} ${geom.leftX},${geom.leftY} ${geom.rightX},${geom.rightY}`}
                        fill={ann.color}
                      />
                    </g>
                  );
                })}
              </svg>
            )}

            {hasValidSelection && drag?.kind !== "create" && HANDLES.map((dir) => (
              <div
                key={dir}
                className="shot-handle"
                data-dir={dir}
                onMouseDown={(event) => handleResizeMouseDown(dir, event)}
              />
            ))}
          </div>

          {selection.w > 2 && selection.h > 2 && (
            <div
              className="shot-size-badge"
              style={{ left: `${sizeBadgePos.left}px`, top: `${sizeBadgePos.top}px` }}
              aria-hidden="true"
            >
              <span>{Math.round(selection.w)} × {Math.round(selection.h)}</span>
              {activeToolHint && <span className="shot-mode-hint">{activeToolHint}</span>}
            </div>
          )}
        </>
      )}

      {showToolbar && (
        <div
          ref={barRef}
          className="shot-bar"
          data-muted={drag !== null || undefined}
          style={{
            left: `${barLayout.left}px`,
            top: `${barLayout.top}px`,
            width: `${barLayout.width}px`,
          }}
          onMouseDown={(event) => event.stopPropagation()}
          onContextMenu={(event) => event.stopPropagation()}
        >
          {statusMsg && (
            <div className="shot-toast" data-tone={statusMsg.tone} role="status">
              {statusMsg.text}
            </div>
          )}

          <form className="shot-input-row" onSubmit={handleSubmit}>
            <div className="shot-avatar" aria-hidden="true">
              <PartnerAvatar agent={defaultAgent} size="sm" />
            </div>

            <input
              ref={inputRef}
              className="shot-input"
              type="text"
              value={text}
              placeholder={
                quickPeek
                  ? tr("继续追问或微调，如「翻成英文」「精简为 3 条」…", "Ask a follow-up or tweak, e.g. \"Translate to English\", \"Summarize in 3 bullets\"…")
                  : tr("问这张截图…（直接回车复制截图）", "Ask about this screenshot… (Press Enter to copy)")
              }
              onChange={(event) => {
                setText(event.target.value);
                if (statusMsg) setStatusMsg(null);
              }}
              onCompositionStart={ime.onCompositionStart}
              onCompositionEnd={ime.onCompositionEnd}
              onBlur={ime.onBlur}
              onKeyDown={handleInputKeyDown}
            />

            {voice.supported && (
              <Tooltip content={voice.listening ? tr("停止语音输入", "Stop voice input") : tr("语音输入", "Voice input")} placement="up" renderAnchor={(props) => (
                <button
                  {...props}
                  type="button"
                  className="shot-mic-btn"
                  data-active={voice.listening || undefined}
                  aria-label={voice.listening ? tr("停止语音输入", "Stop voice input") : tr("语音输入", "Voice input")}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => voice.toggle()}
                >
                  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z" />
                    <path d="M19 10v2a7 7 0 0 1-14 0v-2" />
                    <line x1="12" x2="12" y1="19" y2="22" />
                  </svg>
                </button>
              )} />
            )}

            <Tooltip content={tr("发送提问 (↵)", "Send question (↵)")} placement="up" renderAnchor={(props) => (
              <button
                {...props}
                type="submit"
                className="shot-send-btn"
                disabled={busy || !text.trim()}
                aria-label={tr("发送提问", "Send question")}
                onMouseDown={(event) => event.preventDefault()}
              >
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.3" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M12 19V5" />
                  <path d="m5 12 7-7 7 7" />
                </svg>
              </button>
            )} />
          </form>

          {!quickPeek ? (
            <div className="shot-actions-row">
              <div className="shot-chips" role="toolbar" aria-label={tr("截图快捷动作", "Screenshot quick actions")}>
                {shotChips.map((chip, idx) => (
                  <button
                    key={chip.id}
                    type="button"
                    className="shot-chip"
                    disabled={busy}
                    title={`${chip.label} (${mac ? `⌘${idx + 1}` : `Ctrl+${idx + 1}`})`}
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => { void triggerChip(chip); }}
                  >
                    {chip.label}
                  </button>
                ))}
              </div>

              <div className="shot-right-group">
                <div className="shot-tool-group" role="group" aria-label={tr("轻批注与隐私打码", "Quick annotations and privacy blur")}>
                  <Tooltip content={tr("框选重点 (R)", "Highlight Rectangle (R)")} placement="up" renderAnchor={(props) => (
                    <button
                      {...props}
                      type="button"
                      className="shot-icon-btn"
                      data-active={activeTool === "rect" || undefined}
                      style={activeTool === "rect" ? { color: annotationColor } : undefined}
                      aria-label={tr("框选重点", "Highlight Rectangle")}
                      aria-pressed={activeTool === "rect"}
                      onMouseDown={(event) => event.preventDefault()}
                      onClick={() => toggleAnnotationTool("rect")}
                    >
                      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
                        <rect x="4" y="5" width="16" height="14" rx="2.5" />
                      </svg>
                    </button>
                  )} />

                  <Tooltip content={tr("箭头标注 (A)", "Arrow Annotation (A)")} placement="up" renderAnchor={(props) => (
                    <button
                      {...props}
                      type="button"
                      className="shot-icon-btn"
                      data-active={activeTool === "arrow" || undefined}
                      style={activeTool === "arrow" ? { color: annotationColor } : undefined}
                      aria-label={tr("箭头标注", "Arrow Annotation")}
                      aria-pressed={activeTool === "arrow"}
                      onMouseDown={(event) => event.preventDefault()}
                      onClick={() => toggleAnnotationTool("arrow")}
                    >
                      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
                        <path d="M5 19 19 5" />
                        <path d="M11 5h8v8" />
                      </svg>
                    </button>
                  )} />

                  <Tooltip content={tr("马赛克打码 (M) · 复制与发给伙伴前彻底抹除原图", "Mosaic Blur (M) · Permanently erases pixels before copying or sending to Partner")} placement="up" renderAnchor={(props) => (
                    <button
                      {...props}
                      type="button"
                      className="shot-icon-btn"
                      data-active={activeTool === "mosaic" || undefined}
                      aria-label={tr("马赛克打码", "Mosaic Blur")}
                      aria-pressed={activeTool === "mosaic"}
                      onMouseDown={(event) => event.preventDefault()}
                      onClick={() => toggleAnnotationTool("mosaic")}
                    >
                      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                        <rect x="3.5" y="3.5" width="5.5" height="5.5" rx="1" fill="currentColor" stroke="none" />
                        <rect x="9.25" y="9.25" width="5.5" height="5.5" rx="1" fill="currentColor" stroke="none" />
                        <rect x="15" y="3.5" width="5.5" height="5.5" rx="1" fill="currentColor" fillOpacity="0.45" stroke="none" />
                        <rect x="3.5" y="15" width="5.5" height="5.5" rx="1" fill="currentColor" fillOpacity="0.45" stroke="none" />
                        <rect x="15" y="15" width="5.5" height="5.5" rx="1" fill="currentColor" stroke="none" />
                      </svg>
                    </button>
                  )} />

                  <Tooltip
                    content={annotations.length > 0
                      ? tr("撤销上一步标注 ({shortcut})", "Undo last annotation ({shortcut})", { shortcut: mac ? "⌘Z" : "Ctrl+Z" })
                      : tr("暂无可撤销标注", "No annotations to undo")}
                    placement="up"
                    renderAnchor={(props) => (
                      <button
                        {...props}
                        type="button"
                        className="shot-icon-btn"
                        disabled={annotations.length === 0}
                        aria-label={tr("撤销标注", "Undo annotation")}
                        onMouseDown={(event) => event.preventDefault()}
                        onClick={undoAnnotation}
                      >
                        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
                          <path d="M9 14 4 9l5-5" />
                          <path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11" />
                        </svg>
                      </button>
                    )}
                  />

                  {(activeTool === "rect" || activeTool === "arrow") && (
                    <div
                      className="shot-color-popover"
                      data-placement={barLayout.colorPopoverPlacement}
                      role="radiogroup"
                      aria-label={tr("标注颜色", "Annotation color")}
                    >
                      {ANNOTATION_COLORS.map((swatch) => {
                        const swatchLabel = swatch.id === "red"
                          ? tr("红色", "Red")
                          : swatch.id === "amber"
                            ? tr("橙黄", "Amber")
                            : tr("蓝色", "Blue");
                        return (
                          <button
                            key={swatch.id}
                            type="button"
                            className="shot-color-swatch"
                            data-selected={annotationColor === swatch.value || undefined}
                            title={swatchLabel}
                            aria-label={swatchLabel}
                            aria-checked={annotationColor === swatch.value}
                            role="radio"
                            onMouseDown={(event) => event.preventDefault()}
                            onClick={() => setAnnotationColor(swatch.value)}
                          >
                            <span className="shot-color-fill" style={{ background: swatch.value }} />
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>

                <span className="shot-sep" aria-hidden="true" />

                <div className="shot-btn-pair">
                  <Tooltip content={tr("钉在屏幕置顶参考 (P)", "Pin on Screen (P)")} placement="up" renderAnchor={(props) => (
                    <button
                      {...props}
                      type="button"
                      className="shot-icon-btn"
                      disabled={busy}
                      aria-label={tr("钉在屏幕", "Pin on screen")}
                      onMouseDown={(event) => event.preventDefault()}
                      onClick={() => { void pinSelectionToScreen(); }}
                    >
                      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
                        <path d="M12 17v5" />
                        <path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16h14v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1Z" />
                      </svg>
                    </button>
                  )} />

                  <Tooltip content={tr("保存为 PNG ({shortcut})", "Save as PNG ({shortcut})", { shortcut: mac ? "⌘S" : "Ctrl+S" })} placement="up" renderAnchor={(props) => (
                    <button
                      {...props}
                      type="button"
                      className="shot-icon-btn"
                      disabled={busy}
                      aria-label={tr("保存 PNG", "Save PNG")}
                      onMouseDown={(event) => event.preventDefault()}
                      onClick={() => { void saveSelectionPng(); }}
                    >
                      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
                        <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
                        <polyline points="7 10 12 15 17 10" />
                        <line x1="12" x2="12" y1="15" y2="3" />
                      </svg>
                    </button>
                  )} />
                </div>

                <span className="shot-sep" aria-hidden="true" />

                <div className="shot-btn-pair">
                  <Tooltip content={tr("取消截屏 (Esc)", "Cancel screenshot (Esc)")} placement="up" renderAnchor={(props) => (
                    <button
                      {...props}
                      type="button"
                      className="shot-icon-btn"
                      data-kind="cancel"
                      aria-label={tr("取消截屏", "Cancel screenshot")}
                      onMouseDown={(event) => event.preventDefault()}
                      onClick={() => dismissOverlay(true)}
                    >
                      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round">
                        <path d="M18 6 6 18" />
                        <path d="m6 6 12 12" />
                      </svg>
                    </button>
                  )} />
                  <Tooltip content={tr("复制截图并完成 (↵ / {shortcut})", "Copy screenshot & finish (↵ / {shortcut})", { shortcut: mac ? "⌘C" : "Ctrl+C" })} placement="up" renderAnchor={(props) => (
                    <button
                      {...props}
                      type="button"
                      className="shot-icon-btn"
                      data-kind="confirm"
                      disabled={busy}
                      aria-label={tr("复制截图并完成", "Copy screenshot and finish")}
                      onMouseDown={(event) => event.preventDefault()}
                      onClick={() => { void copySelectionAndClose(); }}
                    >
                      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.3" strokeLinecap="round" strokeLinejoin="round">
                        <path d="M20 6 9 17l-5-5" />
                      </svg>
                    </button>
                  )} />
                </div>
              </div>
            </div>
          ) : (
            <>
              <section
                ref={peekBodyRef}
                className="shot-peek-canvas"
                style={{ maxHeight: `${barLayout.peekMaxHeight}px` }}
                aria-label={quickPeek.title}
              >
                <div className="shot-peek-inner">
                  {(quickPeek.displayPrompt || quickPeek.agentName) && (
                    <div className="shot-peek-eyebrow">
                      {quickPeek.agentName ? `${quickPeek.agentName} · ` : ""}{quickPeek.displayPrompt}
                    </div>
                  )}
                  {quickPeek.status === "running" && !quickPeek.output ? (
                    <div className="shot-peek-loading" role="status">
                      <span className="shot-peek-dot" aria-hidden="true" />
                      <span>{tr("正在分析截图…", "Analyzing screenshot…")}</span>
                    </div>
                  ) : quickPeek.status === "error" ? (
                    <div className="shot-peek-error">{quickPeek.output}</div>
                  ) : (
                    <>
                      <div className="shot-peek-md">
                        <ShotPeekMarkdown
                          output={quickPeek.output}
                          streaming={quickPeek.status === "streaming"}
                        />
                        {quickPeek.status === "streaming" && <span className="shot-peek-cursor" aria-hidden="true" />}
                      </div>
                      {quickPeek.status === "done" && (
                        <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginTop: 8 }} role="group" aria-label={tr("快捷微调", "Quick tweaks")}>
                          {quickPeek.usedLocalOcr && (
                            <button
                              type="button"
                              className="shot-footer-btn"
                              style={{ fontSize: 11.5, padding: "2px 8px" }}
                              onMouseDown={(event) => event.preventDefault()}
                              onClick={() => {
                                void runQuickPeek({
                                  title: quickPeek.title,
                                  actionId: quickPeek.actionId,
                                  prompt: "",
                                  isFollowUp: false,
                                  forceAi: true,
                                });
                              }}
                            >
                              {tr("AI 精修", "Refine with AI")}
                            </button>
                          )}
                          {getShotPeekTweakChips().map((chip) => (
                            <button
                              key={chip}
                              type="button"
                              className="shot-footer-btn"
                              style={{ fontSize: 11.5, padding: "2px 8px" }}
                              onMouseDown={(event) => event.preventDefault()}
                              onClick={() => {
                                void runQuickPeek({
                                  title: quickPeek.title,
                                  actionId: quickPeek.actionId,
                                  prompt: chip,
                                  isFollowUp: true,
                                });
                              }}
                            >
                              {chip}
                            </button>
                          ))}
                        </div>
                      )}
                    </>
                  )}
                </div>
              </section>

              <footer className="shot-peek-footer">
                <button
                  type="button"
                  className="shot-footer-btn"
                  data-done={quickPeek.copied || undefined}
                  disabled={!quickPeek.output}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => {
                    if (!quickPeek.output) return;
                    void invoke("copy_text", { text: quickPeek.output }).then(() => {
                      setQuickPeek((prev) => (prev ? { ...prev, copied: true } : null));
                    }).catch(() => {});
                  }}
                >
                  {quickPeek.copied ? tr("已复制回答", "Copied Answer") : tr("复制回答", "Copy Answer")}
                </button>

                <button
                  type="button"
                  className="shot-footer-btn"
                  disabled={busy}
                  data-done={quickPeek.copiedImage || undefined}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => { void copySelection(false); }}
                >
                  {quickPeek.copiedImage ? tr("已复制截图", "Copied Image") : tr("复制截图", "Copy Image")}
                </button>

                <button
                  type="button"
                  className="shot-footer-btn"
                  disabled={busy}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => { void pinSelectionToScreen(); }}
                >
                  {tr("钉在屏幕", "Pin on Screen")}
                </button>

                <button
                  type="button"
                  className="shot-footer-btn"
                  disabled={busy}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => { void dispatchShotAsTask(); }}
                >
                  {tr("+ 后台任务", "+ Background Task")}
                </button>

                <div className="shot-right-group">
                  {quickPeek.status === "running" || quickPeek.status === "streaming" ? (
                    <button
                      type="button"
                      className="shot-footer-btn"
                      onMouseDown={(event) => event.preventDefault()}
                      onClick={() => abortQuickPeekStream()}
                    >
                      {tr("停止", "Stop")}
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="shot-footer-btn"
                      onMouseDown={(event) => event.preventDefault()}
                      onClick={() => {
                        setQuickPeek(null);
                        requestAnimationFrame(() => inputRef.current?.focus({ preventScroll: true }));
                      }}
                    >
                      {tr("返回", "Back")}
                    </button>
                  )}

                  <button
                    type="button"
                    className="shot-footer-primary"
                    title={tr("转入指挥台深聊 ({shortcut})", "Continue in Workspace ({shortcut})", { shortcut: mac ? "⌘↵" : "Ctrl+↵" })}
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => { void handoffToDesk(); }}
                  >
                    {tr("继续深聊", "Continue Chat")} {mac ? "⌘↵" : "Ctrl+↵"}
                  </button>
                </div>
              </footer>
            </>
          )}
        </div>
      )}
    </div>
  );
}
