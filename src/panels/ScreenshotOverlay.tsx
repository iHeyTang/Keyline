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
import { Tooltip } from "../../packages/ui/index.js";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import remend from "remend";
import type { AgentProfile, QuickAction } from "../../packages/agent/protocol.ts";
import { selectInlineContextActions } from "../shared/context-quick-actions";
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
  agentId?: string;
  agentName?: string;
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

const SHOT_PEEK_TWEAK_CHIPS = ["更精简", "提取待办", "翻译成中文", "翻译成英文"] as const;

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
  const [quickActions, setQuickActions] = useState<QuickAction[] | undefined>(undefined);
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

  const barRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const peekBodyRef = useRef<HTMLDivElement>(null);
  const activeSessionIdRef = useRef<string | null>(null);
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
    cachedCropRef.current = null;
    setSession(null);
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
    if (!quickActions) return SHOT_CHIPS;
    const matched = selectInlineContextActions(["image"], "", {
      hasImage: true,
      playbooks: quickActions,
      strictBuiltins: true,
    }).filter((a) => a.kind !== "background_task");
    const peekChips: QuickChip[] = matched.map((a) => ({
      id: a.id,
      label: a.label,
      actionId: a.playbook?.id ?? a.id,
      kind: "peek",
    }));
    return [
      ...peekChips,
      { id: "note", label: "存入笔记", actionId: "save_note", kind: "save_note" },
    ];
  }, [quickActions]);

  const loadSession = useCallback((meta: ScreenshotSessionMeta) => {
    abortQuickPeekStream();
    stopVoiceRef.current();
    activeSessionIdRef.current = meta.id;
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
    refreshDefaultAgent();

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
            ? { ...prev, ...agentPatch, status: "streaming", output: payload.text!, copied: false, savedNote: false }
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
            ? { ...prev, ...agentPatch, status: "done", output: payload.text!.trim() || prev.output || "未生成可用内容。" }
            : prev));
        } else if (payload.type === "aborted") {
          activeStreamIdRef.current = null;
          setQuickPeek((prev) => (prev && prev.streamId === payload.streamId
            ? { ...prev, ...agentPatch, status: "done", output: prev.output || "已停止生成。" }
            : prev));
        } else if (payload.type === "error") {
          activeStreamIdRef.current = null;
          setQuickPeek((prev) => (prev && prev.streamId === payload.streamId
            ? { ...prev, ...agentPatch, status: "error", output: payload.error || "处理失败，请检查承接伙伴的执行引擎。" }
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

  const cropSelectionPng = useCallback(async (copyToClipboard = false): Promise<{ base64: string; name: string } | null> => {
    if (!session || !selection || selection.w < MIN_SELECTION || selection.h < MIN_SELECTION) {
      return null;
    }
    const key = `${session.id}:${selection.x.toFixed(1)},${selection.y.toFixed(1)},${selection.w.toFixed(1)},${selection.h.toFixed(1)}`;
    if (cachedCropRef.current?.key === key) {
      if (copyToClipboard) {
        void invoke("screenshot_overlay_copy_region", {
          sessionId: session.id,
          x: selection.x,
          y: selection.y,
          width: selection.w,
          height: selection.h,
        }).catch(() => {});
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
    } catch {
      return null;
    }
  }, [selection, session]);

  const copySelectionAndClose = useCallback(async () => {
    if (busy || !session || !selection || selection.w < MIN_SELECTION || selection.h < MIN_SELECTION) return;
    setBusy(true);
    try {
      await invoke("screenshot_overlay_copy_region", {
        sessionId: session.id,
        x: selection.x,
        y: selection.y,
        width: selection.w,
        height: selection.h,
      });
      dismissOverlay(true);
    } catch (failure) {
      setBusy(false);
      setStatusMsg({
        tone: "error",
        text: typeof failure === "string" ? failure : "复制截图失败。",
      });
    }
  }, [busy, dismissOverlay, selection, session]);

  const copySelectionSilently = useCallback(async () => {
    if (!session || !selection || selection.w < MIN_SELECTION || selection.h < MIN_SELECTION) return false;
    try {
      await invoke("screenshot_overlay_copy_region", {
        sessionId: session.id,
        x: selection.x,
        y: selection.y,
        width: selection.w,
        height: selection.h,
      });
      return true;
    } catch {
      return false;
    }
  }, [selection, session]);

  const runQuickPeek = useCallback(async (opts: {
    title: string;
    actionId: string;
    prompt: string;
    isFollowUp?: boolean;
  }) => {
    const cropped = await cropSelectionPng(true);
    if (!cropped) return;
    abortQuickPeekStream();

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
      const res = await invoke<{ result: string; aborted?: boolean; agentId?: string; agentName?: string }>("agent_workspace_rpc", {
        method: "context_quick_run",
        args: {
          streamId,
          actionId: opts.actionId,
          ...(prevPeek?.agentId ? { agentId: prevPeek.agentId } : {}),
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
            ...(res?.agentId ? { agentId: res.agentId } : {}),
            ...(res?.agentName ? { agentName: res.agentName } : {}),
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
            output: typeof failure === "string" ? failure : "快答失败，请检查承接伙伴的执行引擎配置。",
          }
        : prev));
    }
  }, [abortQuickPeekStream, cropSelectionPng, quickPeek]);

  const saveToNote = useCallback(async (opts?: { noteText?: string; title?: string; closeAfter?: boolean }) => {
    const cropped = await cropSelectionPng(false);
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
    const cropped = await cropSelectionPng(false);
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

  const dispatchShotAsTask = useCallback(async () => {
    const cropped = await cropSelectionPng(false);
    if (!cropped || busy) return;
    abortQuickPeekStream();
    setBusy(true);
    const typed = text.trim();
    const body = quickPeek
      ? [
          quickPeek.displayPrompt ? `问题：${quickPeek.displayPrompt}` : "",
          quickPeek.output ? `初步结果：\n${quickPeek.output}` : "",
          typed ? `进一步要求：${typed}` : "请基于这张截图与初步结果继续推进并交付完整结论。",
        ].filter(Boolean).join("\n\n")
      : (typed || "请处理这张截图并交付完整结论。");
    try {
      await invoke("agent_workspace_rpc", {
        method: "matter_create",
        args: {
          requestId: crypto.randomUUID(),
          title: (typed || quickPeek?.displayPrompt || "处理截图").slice(0, 48),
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
      setStatusMsg({ tone: "ok", text: "已派发为后台任务" });
      window.setTimeout(() => dismissOverlay(true), 600);
    } catch (failure) {
      setBusy(false);
      setStatusMsg({
        tone: "error",
        text: typeof failure === "string" ? failure : "派发后台任务失败。",
      });
    }
  }, [abortQuickPeekStream, busy, cropSelectionPng, dismissOverlay, quickPeek, text]);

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
        if (num >= 1 && num <= shotChips.length) {
          event.preventDefault();
          void triggerChip(shotChips[num - 1]!);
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

            <Tooltip content={voice.listening ? "停止语音输入" : "语音输入"} placement="up" renderAnchor={(props) => (
              <button
                {...props}
                type="button"
                className="shot-mic-btn"
                data-active={voice.listening || undefined}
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
            )} />

            <Tooltip content="发送提问 (↵)" placement="up" renderAnchor={(props) => (
              <button
                {...props}
                type="submit"
                className="shot-send-btn"
                disabled={busy || !text.trim()}
                aria-label="发送提问"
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
              <div className="shot-chips" role="toolbar" aria-label="截图快捷动作">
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
                {statusMsg && (
                  <span className="shot-status-pill" data-tone={statusMsg.tone}>
                    {statusMsg.text}
                  </span>
                )}
                <span className="shot-sep" aria-hidden="true" />
                <Tooltip content="取消截屏 (Esc)" placement="up" renderAnchor={(props) => (
                  <button
                    {...props}
                    type="button"
                    className="shot-icon-btn"
                    data-kind="cancel"
                    aria-label="取消截屏"
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => dismissOverlay(true)}
                  >
                    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round">
                      <path d="M18 6 6 18" />
                      <path d="m6 6 12 12" />
                    </svg>
                  </button>
                )} />
                <Tooltip content={`复制截图并完成 (↵ / ${mac ? "⌘C" : "Ctrl+C"})`} placement="up" renderAnchor={(props) => (
                  <button
                    {...props}
                    type="button"
                    className="shot-icon-btn"
                    data-kind="confirm"
                    disabled={busy}
                    aria-label="复制截图并完成"
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => { void copySelectionAndClose(); }}
                  >
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round">
                      <path d="M20 6 9 17l-5-5" />
                    </svg>
                  </button>
                )} />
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
                      <span>正在分析截图…</span>
                    </div>
                  ) : quickPeek.status === "error" ? (
                    <div className="shot-peek-error">{quickPeek.output}</div>
                  ) : (
                    <>
                      <div className="shot-peek-md">
                        <Markdown remarkPlugins={[remarkGfm]}>
                          {quickPeek.status === "streaming" ? remend(quickPeek.output) : quickPeek.output}
                        </Markdown>
                        {quickPeek.status === "streaming" && <span className="shot-peek-cursor" aria-hidden="true" />}
                      </div>
                      {quickPeek.status === "done" && (
                        <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginTop: 8 }} role="group" aria-label="快捷微调">
                          {SHOT_PEEK_TWEAK_CHIPS.map((chip) => (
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

                <button
                  type="button"
                  className="shot-footer-btn"
                  disabled={busy}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => { void dispatchShotAsTask(); }}
                >
                  + 后台任务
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
