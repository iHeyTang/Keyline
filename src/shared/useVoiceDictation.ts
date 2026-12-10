import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  detectSystemPermissionFromMessage,
  type SystemPermissionKind,
} from "./system-permissions";

interface NativeVoiceEvent {
  state: "listening" | "stopped" | "error";
  text: string;
  isFinal: boolean;
  error?: string;
  permissionKind?: SystemPermissionKind;
}

interface WebSpeechRecognitionLike {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  onresult: ((event: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => void) | null;
  onerror: ((event: { error?: string }) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
}

export function useVoiceDictation({
  getCurrentText,
  onTextChange,
  locale = "zh-CN",
}: {
  getCurrentText: () => string;
  onTextChange: (nextText: string) => void;
  locale?: string;
}) {
  const [listening, setListening] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [permissionKind, setPermissionKind] = useState<SystemPermissionKind | null>(null);
  const activeSessionRef = useRef(false);
  const basePrefixRef = useRef("");
  const webRecRef = useRef<WebSpeechRecognitionLike | null>(null);
  const onTextChangeRef = useRef(onTextChange);
  const getCurrentTextRef = useRef(getCurrentText);
  onTextChangeRef.current = onTextChange;
  getCurrentTextRef.current = getCurrentText;

  const combineWithPrefix = useCallback((spoken: string) => {
    const clean = spoken.trim();
    const prefix = basePrefixRef.current;
    if (!clean) return prefix;
    if (!prefix) return clean;
    const needsSpace = /[a-zA-Z0-9]$/.test(prefix) && /^[a-zA-Z0-9]/.test(clean);
    return `${prefix}${needsSpace ? " " : ""}${clean}`;
  }, []);

  useEffect(() => {
    if (!isTauri()) return;
    let mounted = true;
    let unlisten: UnlistenFn | null = null;
    void listen<NativeVoiceEvent>("voice-dictation-event", ({ payload }) => {
      if (!mounted || !activeSessionRef.current) return;
      if (payload.text) {
        onTextChangeRef.current(combineWithPrefix(payload.text));
      }
      if (payload.state === "listening") {
        setListening(true);
        setError(null);
        setPermissionKind(null);
      } else if (payload.state === "error") {
        activeSessionRef.current = false;
        setListening(false);
        const msg = payload.error || "语音输入失败。";
        setError(msg);
        setPermissionKind(payload.permissionKind ?? detectSystemPermissionFromMessage(msg));
      } else {
        activeSessionRef.current = false;
        setListening(false);
      }
    }).then((fn) => {
      if (mounted) unlisten = fn;
      else fn();
    });
    return () => {
      mounted = false;
      unlisten?.();
      if (activeSessionRef.current) {
        activeSessionRef.current = false;
        void invoke("voice_dictation_stop").catch(() => {});
      }
    };
  }, [combineWithPrefix]);

  const stop = useCallback(() => {
    activeSessionRef.current = false;
    setListening(false);
    if (webRecRef.current) {
      try { webRecRef.current.stop(); } catch { /* ignore */ }
      webRecRef.current = null;
    }
    if (isTauri()) {
      void invoke("voice_dictation_stop").catch(() => {});
    }
  }, []);

  const clearError = useCallback(() => {
    setError(null);
    setPermissionKind(null);
  }, []);

  const start = useCallback(async () => {
    setError(null);
    setPermissionKind(null);
    basePrefixRef.current = getCurrentTextRef.current().trimEnd();
    activeSessionRef.current = true;

    if (isTauri()) {
      try {
        setListening(true);
        await invoke("voice_dictation_start", { locale });
      } catch (failure) {
        activeSessionRef.current = false;
        setListening(false);
        const msg = typeof failure === "string" ? failure : "无法启动语音输入。";
        setError(msg);
        setPermissionKind(detectSystemPermissionFromMessage(msg));
      }
      return;
    }

    const win = window as unknown as {
      SpeechRecognition?: new () => WebSpeechRecognitionLike;
      webkitSpeechRecognition?: new () => WebSpeechRecognitionLike;
    };
    const Ctor = win.SpeechRecognition ?? win.webkitSpeechRecognition;
    if (!Ctor) {
      activeSessionRef.current = false;
      setError("当前环境不支持语音输入。");
      return;
    }
    try {
      const rec = new Ctor();
      rec.lang = locale;
      rec.continuous = true;
      rec.interimResults = true;
      rec.onresult = (event) => {
        if (!activeSessionRef.current) return;
        let combined = "";
        for (let i = 0; i < event.results.length; i += 1) {
          combined += event.results[i]?.[0]?.transcript ?? "";
        }
        if (combined.trim()) {
          onTextChangeRef.current(combineWithPrefix(combined));
        }
      };
      rec.onerror = (event) => {
        activeSessionRef.current = false;
        setListening(false);
        setError(event.error ? `语音识别出错：${event.error}` : "语音识别出错。");
      };
      rec.onend = () => {
        activeSessionRef.current = false;
        setListening(false);
        webRecRef.current = null;
      };
      webRecRef.current = rec;
      setListening(true);
      rec.start();
    } catch {
      activeSessionRef.current = false;
      setListening(false);
      setError("无法启动浏览器语音输入。");
    }
  }, [combineWithPrefix, locale]);

  const toggle = useCallback(() => {
    if (listening) {
      stop();
    } else {
      void start();
    }
  }, [listening, start, stop]);

  return { listening, error, permissionKind, start, stop, toggle, clearError };
}
