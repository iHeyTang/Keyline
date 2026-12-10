import {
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
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import remend from "remend";
import type { AgentProfile } from "../../packages/agent/protocol.ts";
import { useImeCompositionGuard } from "../shared/useImeGuard";
import { useVoiceDictation } from "../shared/useVoiceDictation";
import { PartnerAvatar } from "./PartnerAvatar";
import "./screenshot-overlay.css";

interface ScreenshotSessionMeta {
  id: string;
  width: number;
  height: number;
  scale: number;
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
  | { kind: "resize"; dir: HandleDir; startX: number; startY: number; origin: SelectionRect };

interface QuickStreamEvent {
  streamId: string;
  type: "delta" | "done" | "aborted" | "error";
  text?: string;
  error?: string;
}

interface QuickPeekState {
  streamId: string;
  title: string;
  actionId: string;
  prompt: string;
  displayPrompt: string;
  status: "running" | "streaming" | "done" | "error";
  output: string;
  copied?: boolean;
  copiedImage?: boolean;
  savedNote?: boolean;
  history: Array<{ role: "user" | "assistant"; content: string }>;
}

interface QuickChip {
  id: string;
  label: string;
  actionId: string;
  kind: "peek" | "save_note";
}

const SHOT_CHIPS: QuickChip[] = [
  { id: "ocr", label: "提取文字", actionId: "ocr_image", kind: "peek" },
  { id: "translate", label: "翻译图文", actionId: "translate_image", kind: "peek" },
  { id: "explain", label: "解释界面", actionId: "explain_image", kind: "peek" },
  { id: "note", label: "存入笔记", actionId: "save_note", kind: "save_note" },
];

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
  const [session, setSession] = useState<ScreenshotSessionMeta | null>(null);
  const [imageUrl, setImageUrl] = useState<string | null>(null);
  const [selection, setSelection] = useState<SelectionRect | null>(null);
  const [drag, setDrag] = useState<DragInteraction | null>(null);
  const [text, setText] = useState("");
  const [quickPeek, setQuickPeek] = useState<QuickPeekState | null>(null);
  const [statusMsg, setStatusMsg] = useState<{ tone: "ok" | "error"; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [defaultAgent, setDefaultAgent] = useState<AgentProfile | null>(null);
  const [barHeight, setBarHeight] = useState(96);
  const [viewport, setViewport] = useState(() => ({
    w: typeof window !== "undefined" ? window.innerWidth : 1440,
    h: typeof window !== "undefined" ? window.innerHeight : 900,
  }));

  const imgRef = useRef<HTMLImageElement>(null);
  const barRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const peekBodyRef = useRef<HTMLDivElement>(null);
  const activeSessionIdRef = useRef<string | null>(null);
  const revealedSessionIdRef = useRef<string | null>(null);
  const imageUrlRef = useRef<string | null>(null);
  const activeStreamIdRef = useRef<string | null>(null);
  const textRef = useRef(text);
  textRef.current = text;
  const cachedCropRef = useRef<{ key: string; base64: string; name: string } | null>(null);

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
    revealedSessionIdRef.current = null;
    cachedCropRef.current = null;
    if (imageUrlRef.current) {
      URL.revokeObjectURL(imageUrlRef.current);
      imageUrlRef.current = null;
    }
    setSession(null);
    setImageUrl(null);
    setSelection(null);
    setDrag(null);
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

  const triggerReveal = useCallback((sid: string) => {
    if (!sid || activeSessionIdRef.current !== sid || revealedSessionIdRef.current === sid) return;
    revealedSessionIdRef.current = sid;
    if (isTauri()) {
      void invoke("screenshot_overlay_reveal", { sessionId: sid }).catch(() => {});
    }
  }, []);

  const loadSession = useCallback(async (meta: ScreenshotSessionMeta) => {
    abortQuickPeekStream();
    stopVoiceRef.current();
    activeSessionIdRef.current = meta.id;
    revealedSessionIdRef.current = null;
    cachedCropRef.current = null;
    setSession(meta);
    if (meta.width > 0 && meta.height > 0) {
      setViewport({ w: meta.width, h: meta.height });
    }
    setSelection(null);
    setDrag(null);
    setText("");
    setQuickPeek(null);
    setStatusMsg(null);
    setBusy(false);

    try {
      const bytes = await invoke<ArrayBuffer>("screenshot_overlay_image", { sessionId: meta.id });
      if (activeSessionIdRef.current !== meta.id) return;
      const blob = new Blob([bytes], { type: "image/png" });
      const url = URL.createObjectURL(blob);

      // Pre-decode offscreen without relying on requestAnimationFrame, because macOS
      // pauses WKWebView display-link callbacks while the NSWindow is still hidden.
      await Promise.race([
        new Promise<void>((resolve) => {
          const probe = new Image();
          probe.onload = () => {
            if (typeof probe.decode === "function") {
              probe.decode().then(resolve, resolve);
            } else {
              resolve();
            }
          };
          probe.onerror = () => resolve();
          probe.src = url;
        }),
        new Promise<void>((resolve) => window.setTimeout(resolve, 120)),
      ]);

      if (activeSessionIdRef.current !== meta.id) {
        URL.revokeObjectURL(url);
        return;
      }
      if (imageUrlRef.current) {
        URL.revokeObjectURL(imageUrlRef.current);
      }
      imageUrlRef.current = url;
      setImageUrl(url);
      window.setTimeout(() => triggerReveal(meta.id), 16);
    } catch {
      if (activeSessionIdRef.current === meta.id) {
        dismissOverlay(true);
      }
    }
  }, [abortQuickPeekStream, dismissOverlay, triggerReveal]);

  useEffect(() => {
    const onResize = () => setViewport({ w: window.innerWidth, h: window.innerHeight });
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  useEffect(() => {
    if (!isTauri()) return;
    let mounted = true;
    void invoke<AgentProfile[]>("agent_workspace_rpc", { method: "agents_list", args: {} })
      .then((agents) => {
        if (!mounted || !Array.isArray(agents) || agents.length === 0) return;
        const primary = agents.find((a) => a.id === "agent:general") ?? agents[0] ?? null;
        setDefaultAgent(primary);
      })
      .catch(() => {});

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
        if (payload.type === "delta" && typeof payload.text === "string") {
          setQuickPeek((prev) => (prev && prev.streamId === payload.streamId
            ? { ...prev, status: "streaming", output: payload.text!, copied: false, savedNote: false }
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
            ? { ...prev, status: "done", output: payload.text!.trim() || prev.output || "未生成可用内容。" }
            : prev));
        } else if (payload.type === "aborted") {
          activeStreamIdRef.current = null;
          setQuickPeek((prev) => (prev && prev.streamId === payload.streamId
            ? { ...prev, status: "done", output: prev.output || "已停止生成。" }
            : prev));
        } else if (payload.type === "error") {
          activeStreamIdRef.current = null;
          setQuickPeek((prev) => (prev && prev.streamId === payload.streamId
            ? { ...prev, status: "error", output: payload.error || "处理失败，请检查 AI 服务连接。" }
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
      if (imageUrlRef.current) {
        URL.revokeObjectURL(imageUrlRef.current);
        imageUrlRef.current = null;
      }
    };
  }, [clearSessionState, loadSession]);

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

  const handleImageLoad = useCallback(() => {
    const sid = activeSessionIdRef.current;
    if (!sid) return;
    // Do NOT use requestAnimationFrame here: macOS suspends rAF on hidden windows.
    triggerReveal(sid);
  }, [triggerReveal]);

  const cropSelectionPng = useCallback((): { base64: string; name: string } | null => {
    const img = imgRef.current;
    if (!img || !selection || selection.w < MIN_SELECTION || selection.h < MIN_SELECTION) {
      return null;
    }
    const vw = window.innerWidth || session?.width || img.naturalWidth;
    const vh = window.innerHeight || session?.height || img.naturalHeight;
    if (vw <= 0 || vh <= 0 || img.naturalWidth <= 0 || img.naturalHeight <= 0) {
      return null;
    }
    const key = `${session?.id ?? ""}:${selection.x.toFixed(1)},${selection.y.toFixed(1)},${selection.w.toFixed(1)},${selection.h.toFixed(1)}`;
    if (cachedCropRef.current?.key === key) {
      return { base64: cachedCropRef.current.base64, name: cachedCropRef.current.name };
    }
    const scaleX = img.naturalWidth / vw;
    const scaleY = img.naturalHeight / vh;
    const sx = Math.max(0, Math.round(selection.x * scaleX));
    const sy = Math.max(0, Math.round(selection.y * scaleY));
    const sw = Math.max(1, Math.min(img.naturalWidth - sx, Math.round(selection.w * scaleX)));
    const sh = Math.max(1, Math.min(img.naturalHeight - sy, Math.round(selection.h * scaleY)));

    const canvas = document.createElement("canvas");
    canvas.width = sw;
    canvas.height = sh;
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    ctx.drawImage(img, sx, sy, sw, sh, 0, 0, sw, sh);
    const dataUrl = canvas.toDataURL("image/png");
    const comma = dataUrl.indexOf(",");
    if (comma < 0) return null;
    const base64 = dataUrl.slice(comma + 1);
    const name = `screenshot-${Math.floor(Date.now() / 1000)}.png`;
    cachedCropRef.current = { key, base64, name };
    return { base64, name };
  }, [selection, session]);

  const copySelectionAndClose = useCallback(async () => {
    if (busy) return;
    const cropped = cropSelectionPng();
    if (!cropped) return;
    setBusy(true);
    try {
      await invoke("screenshot_overlay_copy_png", { base64: cropped.base64 });
      dismissOverlay(true);
    } catch (failure) {
      setBusy(false);
      setStatusMsg({
        tone: "error",
        text: typeof failure === "string" ? failure : "复制截图失败。",
      });
    }
  }, [busy, cropSelectionPng, dismissOverlay]);

  const copySelectionSilently = useCallback(async () => {
    const cropped = cropSelectionPng();
    if (!cropped) return false;
    try {
      await invoke("screenshot_overlay_copy_png", { base64: cropped.base64 });
      return true;
    } catch {
      return false;
    }
  }, [cropSelectionPng]);

  const runQuickPeek = useCallback(async (opts: {
    title: string;
    actionId: string;
    prompt: string;
    isFollowUp?: boolean;
  }) => {
    const cropped = cropSelectionPng();
    if (!cropped) return;
    abortQuickPeekStream();
    // Mirror the cropped screenshot to clipboard immediately so user can also paste it right away.
    void invoke("screenshot_overlay_copy_png", { base64: cropped.base64 }).catch(() => {});

    const streamId = crypto.randomUUID();
    const prevPeek = opts.isFollowUp ? quickPeek : null;
    const nextHistory = prevPeek && prevPeek.output.trim()
      ? [...prevPeek.history, { role: "assistant" as const, content: prevPeek.output.trim() }]
      : [];

    activeStreamIdRef.current = streamId;
    setStatusMsg(null);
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

    try {
      const res = await invoke<{ result: string; aborted?: boolean }>("agent_workspace_rpc", {
        method: "context_quick_run",
        args: {
          streamId,
          actionId: opts.actionId,
          ...(prevPeek
            ? {
                text: prevPeek.prompt || "请处理这张截图。",
                followUp: {
                  previousOutput: prevPeek.output,
                  instruction: opts.prompt,
                  history: nextHistory,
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
            status: "done",
            output: res?.result?.trim() || prev.output || "未生成可用内容。",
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
            output: typeof failure === "string" ? failure : "快答失败，请检查设置 → AI 服务连接。",
          }
        : prev));
    }
  }, [abortQuickPeekStream, cropSelectionPng, quickPeek]);

  const saveToNote = useCallback(async (opts?: { noteText?: string; title?: string; closeAfter?: boolean }) => {
    const cropped = cropSelectionPng();
    if (!cropped) return false;
    setBusy(true);
    try {
      await invoke("quick_save_note", {
        title: opts?.title ?? (text.trim().slice(0, 48) || cropped.name),
        text: opts?.noteText ?? (text.trim() || `截图记录：${cropped.name}`),
        tags: ["Keyline", "截图"],
        image: { name: cropped.name, mime: "image/png", base64: cropped.base64 },
      });
      setStatusMsg({ tone: "ok", text: "已存入笔记" });
      if (opts?.closeAfter) {
        window.setTimeout(() => dismissOverlay(true), 520);
      } else {
        setBusy(false);
      }
      return true;
    } catch (failure) {
      setBusy(false);
      setStatusMsg({
        tone: "error",
        text: typeof failure === "string" ? failure : "存入笔记失败。",
      });
      return false;
    }
  }, [cropSelectionPng, dismissOverlay, text]);

  const handoffToDesk = useCallback(async () => {
    const cropped = cropSelectionPng();
    if (!cropped) return;
    abortQuickPeekStream();
    const typed = text.trim();
    const draft = quickPeek
      ? [
          quickPeek.displayPrompt ? `问题：${quickPeek.displayPrompt}` : "",
          quickPeek.output ? `初步结果：\n${quickPeek.output}` : "",
          typed ? `进一步需求：${typed}` : "请基于这张截图和初步结果继续深入协助我。",
        ].filter(Boolean).join("\n\n")
      : (typed || "请查看这张截图并协助处理。");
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
        text: typeof failure === "string" ? failure : "打开指挥台失败。",
      });
    }
  }, [abortQuickPeekStream, cropSelectionPng, dismissOverlay, quickPeek, text]);

  const triggerChip = useCallback(async (chip: QuickChip) => {
    if (busy) return;
    if (chip.kind === "save_note") {
      await saveToNote({ closeAfter: true });
      return;
    }
    await runQuickPeek({
      title: chip.label,
      actionId: chip.actionId,
      prompt: text.trim(),
    });
  }, [busy, runQuickPeek, saveToNote, text]);

  // Global mouse move/up while dragging, moving, or resizing selection.
  useEffect(() => {
    if (!drag) return;
    const onMove = (event: MouseEvent) => {
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      if (drag.kind === "create") {
        setSelection(normalizeRect(drag.startX, drag.startY, event.clientX, event.clientY, vw, vh));
      } else if (drag.kind === "move") {
        const dx = event.clientX - drag.startX;
        const dy = event.clientY - drag.startY;
        const nx = clamp(drag.origin.x + dx, 0, Math.max(0, vw - drag.origin.w));
        const ny = clamp(drag.origin.y + dy, 0, Math.max(0, vh - drag.origin.h));
        setSelection({ x: nx, y: ny, w: drag.origin.w, h: drag.origin.h });
      } else if (drag.kind === "resize") {
        const dx = event.clientX - drag.startX;
        const dy = event.clientY - drag.startY;
        setSelection(resizeRect(drag.origin, drag.dir, dx, dy, vw, vh));
      }
    };
    const onUp = () => {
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
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
  }, [drag]);

  // Keyboard shortcuts (Feishu muscle memory + Keyline AI shortcuts).
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || ime.isComposing(event)) return;
      const mod = mac ? event.metaKey : event.ctrlKey;

      if (event.key === "Escape") {
        event.preventDefault();
        if (quickPeek) {
          abortQuickPeekStream();
          setQuickPeek(null);
          requestAnimationFrame(() => inputRef.current?.focus({ preventScroll: true }));
          return;
        }
        dismissOverlay(true);
        return;
      }

      if (mod && event.key.toLowerCase() === "a") {
        const inputFocused = document.activeElement === inputRef.current;
        if (!inputFocused || !textRef.current) {
          event.preventDefault();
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
        if (num >= 1 && num <= SHOT_CHIPS.length) {
          event.preventDefault();
          void triggerChip(SHOT_CHIPS[num - 1]!);
          return;
        }
      }

      if (event.key === "Enter" && selection && !quickPeek && document.activeElement !== inputRef.current) {
        event.preventDefault();
        void copySelectionAndClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    abortQuickPeekStream,
    copySelectionAndClose,
    dismissOverlay,
    handoffToDesk,
    ime,
    mac,
    quickPeek,
    selection,
    triggerChip,
  ]);

  const handleStageMouseDown = (event: ReactMouseEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    if (barRef.current && barRef.current.contains(event.target as Node)) return;
    // When Quick Peek is open, don't accidentally wipe the user's reading session on dim-area click.
    if (quickPeek) return;
    event.preventDefault();
    setStatusMsg(null);
    const startX = event.clientX;
    const startY = event.clientY;
    setSelection({ x: startX, y: startY, w: 0, h: 0 });
    setDrag({ kind: "create", startX, startY });
  };

  const handleSelectionMouseDown = (event: ReactMouseEvent<HTMLDivElement>) => {
    if (event.button !== 0 || !selection) return;
    event.stopPropagation();
    event.preventDefault();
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
      title: isFollowUp ? quickPeek!.title : "截图快答",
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
        title: isFollowUp ? quickPeek!.title : "截图快答",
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
      return { left: 12, top: 12, width: 548, peekMaxHeight: 280 };
    }
    const vw = viewport.w;
    const vh = viewport.h;
    const gap = 10;
    const margin = 12;
    const targetW = quickPeek ? 600 : 548;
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

    const peekMaxHeight = clamp(Math.floor(availableForPeek - 108), 140, 380);
    return { left: Math.round(left), top: Math.round(clamp(top, margin, Math.max(margin, vh - margin - effectiveH))), width: Math.round(width), peekMaxHeight };
  }, [barHeight, quickPeek, selection, viewport.h, viewport.w]);

  const sizeBadgePos = useMemo(() => {
    if (!selection) return { left: 0, top: 0 };
    const top = selection.y >= 32 ? selection.y - 28 : selection.y + 8;
    const left = clamp(selection.x, 8, Math.max(8, viewport.w - 110));
    return { left: Math.round(left), top: Math.round(top) };
  }, [selection, viewport.w]);

  return (
    <div
      className="shot-stage"
      onMouseDown={handleStageMouseDown}
      onContextMenu={(event) => {
        event.preventDefault();
        dismissOverlay(true);
      }}
    >
      {imageUrl && (
        <img
          ref={imgRef}
          className="shot-bg-image"
          src={imageUrl}
          alt=""
          draggable={false}
          onLoad={handleImageLoad}
          onError={() => dismissOverlay(true)}
        />
      )}

      {!selection && (
        <>
          <div className="shot-initial-mask" aria-hidden="true" />
          <div className="shot-guide-pill" aria-hidden="true">
            拖拽框选区域 · {mac ? "⌘A" : "Ctrl+A"} 全屏 · Esc 取消
          </div>
        </>
      )}

      {selection && (
        <>
          <div
            className="shot-selection"
            data-dragging={drag?.kind === "create" || undefined}
            style={{
              left: `${selection.x}px`,
              top: `${selection.y}px`,
              width: `${selection.w}px`,
              height: `${selection.h}px`,
            }}
            onMouseDown={handleSelectionMouseDown}
            onDoubleClick={(event) => {
              event.stopPropagation();
              if (hasValidSelection) void copySelectionAndClose();
            }}
          >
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
              {Math.round(selection.w)} × {Math.round(selection.h)}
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
                  ? "继续追问或微调，如「翻成英文」「精简为 3 条」…"
                  : "问这张截图…（直接回车复制截图）"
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

            <button
              type="button"
              className="shot-mic-btn"
              data-active={voice.listening || undefined}
              title={voice.listening ? "停止语音输入" : "语音输入"}
              aria-label={voice.listening ? "停止语音输入" : "语音输入"}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => voice.toggle()}
            >
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z" />
                <path d="M19 10v2a7 7 0 0 1-14 0v-2" />
                <line x1="12" x2="12" y1="19" y2="22" />
              </svg>
            </button>

            <button
              type="submit"
              className="shot-send-btn"
              disabled={busy || !text.trim()}
              title="发送提问 (↵)"
              aria-label="发送提问"
              onMouseDown={(event) => event.preventDefault()}
            >
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.3" strokeLinecap="round" strokeLinejoin="round">
                <path d="M12 19V5" />
                <path d="m5 12 7-7 7 7" />
              </svg>
            </button>
          </form>

          {!quickPeek ? (
            <div className="shot-actions-row">
              <div className="shot-chips" role="toolbar" aria-label="截图快捷动作">
                {SHOT_CHIPS.map((chip, idx) => (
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
                {statusMsg && (
                  <span className="shot-status-pill" data-tone={statusMsg.tone}>
                    {statusMsg.text}
                  </span>
                )}
                <span className="shot-sep" aria-hidden="true" />
                <button
                  type="button"
                  className="shot-icon-btn"
                  data-kind="cancel"
                  title="取消截屏 (Esc)"
                  aria-label="取消截屏"
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => dismissOverlay(true)}
                >
                  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round">
                    <path d="M18 6 6 18" />
                    <path d="m6 6 12 12" />
                  </svg>
                </button>
                <button
                  type="button"
                  className="shot-icon-btn"
                  data-kind="confirm"
                  disabled={busy}
                  title={`复制截图并完成 (↵ / ${mac ? "⌘C" : "Ctrl+C"})`}
                  aria-label="复制截图并完成"
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => { void copySelectionAndClose(); }}
                >
                  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M20 6 9 17l-5-5" />
                  </svg>
                </button>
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
                  {quickPeek.displayPrompt && (
                    <div className="shot-peek-eyebrow">{quickPeek.displayPrompt}</div>
                  )}
                  {quickPeek.status === "running" && !quickPeek.output ? (
                    <div className="shot-peek-loading" role="status">
                      <span className="shot-peek-dot" aria-hidden="true" />
                      <span>正在分析截图…</span>
                    </div>
                  ) : quickPeek.status === "error" ? (
                    <div className="shot-peek-error">{quickPeek.output}</div>
                  ) : (
                    <div className="shot-peek-md">
                      <Markdown remarkPlugins={[remarkGfm]}>
                        {quickPeek.status === "streaming" ? remend(quickPeek.output) : quickPeek.output}
                      </Markdown>
                      {quickPeek.status === "streaming" && <span className="shot-peek-cursor" aria-hidden="true" />}
                    </div>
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
                  {quickPeek.copied ? "已复制回答" : "复制回答"}
                </button>

                <button
                  type="button"
                  className="shot-footer-btn"
                  data-done={quickPeek.copiedImage || undefined}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => {
                    void copySelectionSilently().then((ok) => {
                      if (ok) {
                        setQuickPeek((prev) => (prev ? { ...prev, copiedImage: true } : null));
                      }
                    });
                  }}
                >
                  {quickPeek.copiedImage ? "已复制截图" : "复制截图"}
                </button>

                <button
                  type="button"
                  className="shot-footer-btn"
                  data-done={quickPeek.savedNote || undefined}
                  disabled={!quickPeek.output && quickPeek.status === "running"}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => {
                    const noteBody = quickPeek.output
                      ? [quickPeek.displayPrompt ? `> ${quickPeek.displayPrompt}` : "", quickPeek.output]
                          .filter(Boolean)
                          .join("\n\n")
                      : "截图记录";
                    void saveToNote({
                      title: quickPeek.displayPrompt.slice(0, 48) || quickPeek.title,
                      noteText: noteBody,
                      closeAfter: false,
                    }).then((ok) => {
                      if (ok) setQuickPeek((prev) => (prev ? { ...prev, savedNote: true } : null));
                    });
                  }}
                >
                  {quickPeek.savedNote ? "已存入笔记" : "存入笔记"}
                </button>

                <div className="shot-right-group">
                  {quickPeek.status === "running" || quickPeek.status === "streaming" ? (
                    <button
                      type="button"
                      className="shot-footer-btn"
                      onMouseDown={(event) => event.preventDefault()}
                      onClick={() => abortQuickPeekStream()}
                    >
                      停止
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
                      返回
                    </button>
                  )}

                  <button
                    type="button"
                    className="shot-footer-primary"
                    title={`转入指挥台深聊 (${mac ? "⌘↵" : "Ctrl+↵"})`}
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => { void handoffToDesk(); }}
                  >
                    继续深聊 {mac ? "⌘↵" : "Ctrl+↵"}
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
