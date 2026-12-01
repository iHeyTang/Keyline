import { createContext, useContext, useEffect, useRef, useState, type MouseEvent, type ReactNode, type Ref } from "react";
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { OpenInLauncherIcon } from "../shared/OpenInLauncherIcon";
import { AgentGlyph } from "../panels/AgentGlyph";
import type { JsonValue } from "../../packages/sdk/index.js";
import { Button, Tooltip } from "../../packages/ui/index.js";
import "../../packages/ui/tooltip.css";
import type { PinnedExtensionLaunch } from "./pinned-extension";

type CaptureView = () => JsonValue | undefined | Promise<JsonValue | undefined>;

export const ContextViewNavigation = createContext<{
  openLauncher: (capture?: CaptureView) => void;
  disabled: boolean;
  error: string;
} | null>(null);

export const PinExtensionNavigation = createContext<{
  launch(state?: JsonValue): PinnedExtensionLaunch | Promise<PinnedExtensionLaunch>;
  onPinned(state?: JsonValue): void;
  disabled?: boolean;
} | null>(null);

export const PinnedWindowTopmost = createContext<{
  enabled: boolean;
  setEnabled(enabled: boolean): void;
} | null>(null);

export const AgentHandoffNavigation = createContext<{
  handoff(title: string, state?: JsonValue): void;
  disabled?: boolean;
} | null>(null);

function SendToAgentButton({ title, capture }: { title: string; capture?: CaptureView }) {
  const navigation = useContext(AgentHandoffNavigation);
  const [pending, setPending] = useState(false);
  const active = useRef(true);
  useEffect(() => {
    active.current = true;
    return () => { active.current = false; };
  }, []);
  if (!navigation) return null;

  async function send() {
    if (!navigation || pending || navigation.disabled) return;
    setPending(true);
    try {
      let state: JsonValue | undefined;
      if (capture) {
        try { state = await capture(); } catch { /* Extension may not export state; still hand off cleanly. */ }
      }
      if (!active.current) return;
      navigation.handoff(title, state);
    } finally {
      if (active.current) setPending(false);
    }
  }

  return (
    <div className="pin-extension-window">
      <Tooltip content="交给 Agent 处理" renderAnchor={(props) => (
        <Button {...props} variant="capsule" iconOnly aria-label="交给 Agent 处理"
          disabled={pending || navigation.disabled} onClick={() => { void send(); }}>
          <AgentGlyph size={15} />
        </Button>
      )} />
    </div>
  );
}

function OpenInNewWindowButton({ capture }: { capture?: CaptureView }) {
  const navigation = useContext(PinExtensionNavigation);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const active = useRef(true);
  useEffect(() => {
    active.current = true;
    return () => { active.current = false; };
  }, []);
  if (!navigation) return null;

  async function open() {
    if (!navigation || pending || navigation.disabled) return;
    setPending(true);
    setError("");
    try {
      const state = await capture?.();
      if (!active.current) return;
      const launch = await navigation.launch(state);
      if (!active.current) return;
      await invoke("open_pinned_extension", { launch });
      if (active.current) navigation.onPinned(state);
    } catch (failure) {
      if (active.current) setError(failure instanceof Error ? failure.message
        : typeof failure === "string" ? failure : "无法打开独立窗口。");
    } finally {
      if (active.current) setPending(false);
    }
  }

  return <div className="pin-extension-window">
    <Tooltip content="在新窗口打开" renderAnchor={(props) => (
      <Button {...props} variant="capsule" iconOnly aria-label="在新窗口打开"
        disabled={pending || navigation.disabled} onClick={() => void open()}>
        <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none">
          <path d="M7.75 3.25h-4.5A1.25 1.25 0 0 0 2 4.5V12c0 .69.56 1.25 1.25 1.25h9c.69 0 1.25-.56 1.25-1.25V8.75M2 6.5h5.75m4-4.5v4.5M9.5 4.25H14"
            stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </Button>
    )} />
    {error && <span className="pin-extension-error keyline-popover-surface keyline-error-text" role="alert">{error}</span>}
  </div>;
}

function OpenInLauncherButton({ capture }: { capture?: CaptureView }) {
  const navigation = useContext(ContextViewNavigation);
  if (!navigation) return null;
  return (
    <div className="open-in-launcher">
      <Button variant="capsule" iconOnly aria-label="在主面板打开"
        title="在主面板打开" disabled={navigation.disabled} onClick={() => navigation.openLauncher(capture)}>
        <OpenInLauncherIcon />
      </Button>
      {navigation.error && <span className="open-in-launcher-error keyline-popover-surface keyline-error-text" role="alert">{navigation.error}</span>}
    </div>
  );
}

function AlwaysOnTopButton() {
  const topmost = useContext(PinnedWindowTopmost);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  if (!topmost) return null;

  async function toggle() {
    if (!topmost || pending) return;
    setPending(true);
    setError("");
    try {
      const enabled = !topmost.enabled;
      await invoke("set_pinned_always_on_top", { enabled });
      topmost.setEnabled(enabled);
    } catch (failure) {
      setError(typeof failure === "string" ? failure : "无法切换置顶。");
    } finally {
      setPending(false);
    }
  }

  return <div className="pin-extension-window">
    <Tooltip content={topmost.enabled ? "取消置顶" : "始终置顶"} renderAnchor={(props) => (
      <Button {...props} variant="capsule" iconOnly aria-label="始终置顶" aria-pressed={topmost.enabled}
        disabled={pending} onClick={() => void toggle()}>
        <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none">
          <path d="M9 2.5 13.5 7l-2.1.7-2.3 2.3-.1 2-5-5 2-.1 2.3-2.3L9 2.5ZM6.5 9.5l-4 4"
            stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </Button>
    )} />
    {error && <span className="pin-extension-error keyline-popover-surface keyline-error-text" role="alert">{error}</span>}
  </div>;
}

interface ExtensionViewHeaderProps {
  title: string;
  onBack: () => void;
  backRef?: Ref<HTMLButtonElement>;
  backDisabled?: boolean;
  pinned?: boolean;
  children?: ReactNode;
  captureForLauncher?: CaptureView;
}

function movePinnedWindow(event: MouseEvent<HTMLElement>) {
  if (event.button !== 0 || event.defaultPrevented || !(event.target instanceof Element)) return;
  if (event.target.closest("button, [role=tooltip]")) return;
  void getCurrentWindow().startDragging().catch(console.error);
}

export function ExtensionViewHeader({ title, onBack, backRef, backDisabled, pinned, children, captureForLauncher }: ExtensionViewHeaderProps) {
  if (pinned && !navigator.platform.startsWith("Mac")) return null;

  return (
    <header className="extension-view-header" onMouseDown={pinned ? movePinnedWindow : undefined}>
      <div className="extension-view-heading">
        <Button variant="capsule" iconOnly ref={backRef} aria-label={pinned ? "关闭窗口" : "返回"}
          title={pinned ? "关闭窗口" : undefined}
          onClick={onBack} disabled={backDisabled}>
          <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none">
            <path d={pinned ? "m4.5 4.5 7 7m0-7-7 7" : "M13 8H3m4-4L3 8l4 4"}
              stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </Button>
        <h1 className="extension-view-title" title={title}>{title}</h1>
      </div>
      {children && <div className="extension-view-accessories">{children}</div>}
      <SendToAgentButton title={title} capture={captureForLauncher} />
      <OpenInLauncherButton capture={captureForLauncher} />
      <OpenInNewWindowButton capture={captureForLauncher} />
      {pinned && <AlwaysOnTopButton />}
    </header>
  );
}
