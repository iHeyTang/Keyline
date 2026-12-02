import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import type { AgentProfile, Channel } from "../../packages/agent/protocol.ts";
import { matchContextAgents, type MatchedContextAgent } from "../shared/agent-context-routing";
import { ExtensionIcon } from "../extensions/ExtensionIcon";
import agentIcon from "./agent-icon.svg";
import { ContextActionRow } from "./ContextActionRow";
import type { ContextHandoffTarget, ContextSnapshot } from "./context-handoff";
import "./context.css";

type MenuKey = "Escape" | "ArrowDown" | "ArrowUp" | "Enter";
type MenuPointer = { contextId: string; position: { x: number; y: number } | null };

function errorMessage(error: unknown) {
  return typeof error === "string" ? error : "操作失败，请重试。";
}

export function ContextPanel() {
  const [snapshot, setSnapshot] = useState<ContextSnapshot | null>(null);
  const [agents, setAgents] = useState<AgentProfile[]>([]);
  const [channels, setChannels] = useState<Channel[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const [activeId, setActiveId] = useState<string>();
  const [draftModeActive, setDraftModeActive] = useState(false);

  const panel = useRef<HTMLElement>(null);
  const actionList = useRef<HTMLDivElement>(null);
  const actionItems = useRef<HTMLDivElement>(null);
  const pointer = useRef<MenuPointer | null>(null);
  const generation = useRef(0);
  const pending = useRef(false);

  const onPassiveKey = useEffectEvent(({ contextId, key }: { contextId: string; key: MenuKey }) => {
    if (contextId === snapshot?.contextId) handleMenuKey(key);
  });
  const onPassivePointer = useEffectEvent((event: MenuPointer) => {
    if (snapshot && event.contextId !== snapshot.contextId) return;
    trackPointer(event);
  });

  useEffect(() => {
    let mounted = true;
    const listeners: UnlistenFn[] = [];
    const keep = (unlisten: UnlistenFn) => (mounted ? listeners.push(unlisten) : unlisten());
    const clear = () => {
      ++generation.current;
      pending.current = false;
      setBusy(false);
      setSnapshot(null);
      setError("");
      pointer.current = null;
      setActiveId(undefined);
      setDraftModeActive(false);
    };

    async function readContext() {
      clear();
      setLoading(true);
      const request = generation.current;
      const isCurrent = () => mounted && generation.current === request;
      try {
        const next = await invoke<ContextSnapshot | null>("context_snapshot");
        if (!isCurrent() || !next) return;
        setSnapshot(next);
        const [agentList, channelList] = await Promise.all([
          invoke<AgentProfile[]>("agent_workspace_rpc", { method: "agents_list", args: {} }).catch(() => []),
          invoke<Channel[]>("agent_workspace_rpc", { method: "channels_list", args: {} }).catch(() => []),
        ]);
        if (!isCurrent()) return;
        if (Array.isArray(agentList)) setAgents(agentList);
        if (Array.isArray(channelList)) setChannels(channelList);
      } catch (failure) {
        if (isCurrent()) setError(errorMessage(failure));
      } finally {
        if (isCurrent()) {
          setLoading(false);
          const menu = panel.current;
          if (document.hasFocus() && menu && !menu.contains(document.activeElement)) menu.focus();
        }
      }
    }

    void Promise.all([
      listen("context-opened", () => { void readContext(); }).then(keep),
      listen("context-closed", clear).then(keep),
      listen<{ contextId: string; key: MenuKey }>("context-menu-key", ({ payload }) => onPassiveKey(payload)).then(keep),
      listen<MenuPointer>("context-menu-pointer", ({ payload }) => onPassivePointer(payload)).then(keep),
    ]).then(() => {
      if (mounted) return readContext();
    }).catch((failure: unknown) => {
      if (mounted) {
        setLoading(false);
        setError(errorMessage(failure));
      }
    });

    return () => {
      mounted = false;
      listeners.forEach((unlisten) => unlisten());
    };
  }, []);

  const { detected, matches } = useMemo(() => {
    if (!snapshot) return { detected: { resources: [], fileExtensions: [], summary: "" }, matches: [] as MatchedContextAgent[] };
    return matchContextAgents(snapshot, agents, channels);
  }, [snapshot, agents, channels]);

  const choices = useMemo(() => matches.map((m) => m.id), [matches]);
  const count = choices.length;
  const active = choices.indexOf(activeId ?? "");
  const enterTarget = Math.max(0, active);

  useLayoutEffect(() => {
    if (!snapshot) return;
    const resize = (height: number | null, actionBounds: number[] | null) => {
      void invoke("set_context_panel_height", { contextId: snapshot.contextId, height, actionBounds }).catch(() => {});
    };
    const menu = panel.current;
    const list = actionList.current;
    const items = actionItems.current;
    if (!menu || !list || !items) return;

    const fit = () => {
      list.toggleAttribute("data-overlay-scrollbar", list.scrollHeight > list.clientHeight && list.clientWidth === list.offsetWidth);
      const bounds = items.querySelector("button[data-choice]:enabled")
        ? [list.offsetLeft + list.clientLeft + items.offsetLeft, list.offsetTop + list.clientTop, items.offsetWidth, list.clientHeight]
        : null;
      if (menu.offsetHeight > 0) resize(menu.offsetHeight, bounds);
    };
    fit();
    let frame = 0;
    const observer = new ResizeObserver(() => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(fit);
    });
    observer.observe(menu);
    observer.observe(list);
    observer.observe(items);
    return () => {
      observer.disconnect();
      cancelAnimationFrame(frame);
    };
  }, [snapshot, busy, matches.length, loading]);

  function syncPointerChoice() {
    const last = pointer.current;
    if (!last || last.contextId !== snapshot?.contextId || !panel.current) return;
    const pos = last.position;
    const row = pos && document.elementFromPoint(pos.x, pos.y)?.closest<HTMLButtonElement>("button[data-choice]:enabled");
    const choice = row && panel.current.contains(row) ? row.dataset.choice : undefined;
    setActiveId(choice);
    setDraftModeActive(Boolean(choice && row?.dataset.part === "launcher"));
  }

  function trackPointer(event: MenuPointer) {
    pointer.current = event;
    syncPointerChoice();
  }

  const refreshPointerChoice = useEffectEvent(syncPointerChoice);
  useLayoutEffect(() => {
    refreshPointerChoice();
  }, [snapshot, matches, busy]);

  function focusChoice(id: string, draftOnly = false) {
    pointer.current = null;
    setActiveId(id);
    setDraftModeActive(draftOnly);
  }

  function transfer(target: ContextHandoffTarget) {
    return invoke<void>("open_context_in_launcher", { contextId: snapshot?.contextId, target });
  }

  function activate(index: number, draftOnly = false) {
    if (pending.current || !snapshot) return;
    const match = matches[index];
    if (!match) return;
    pending.current = true;
    const request = generation.current;
    const isCurrent = () => generation.current === request;
    setBusy(true);
    setError("");
    void transfer({
      kind: "agent",
      ...(match.agent ? { agentId: match.agent.id } : {}),
      ...(match.channel ? { channelId: match.channel.id } : {}),
      promptText: match.promptText,
      sendImmediately: !draftOnly,
    }).catch((failure: unknown) => {
      if (isCurrent()) setError(errorMessage(failure));
    }).finally(() => {
      if (isCurrent()) {
        pending.current = false;
        setBusy(false);
      }
    });
  }

  function dismiss() {
    void invoke("dismiss_context").catch((failure: unknown) => { setError(errorMessage(failure)); });
  }

  function handleMenuKey(key: MenuKey, repeat = false) {
    if (key === "Escape") {
      if (!repeat) dismiss();
    } else if (key === "ArrowDown" || key === "ArrowUp") {
      if (!count || pending.current) return false;
      const next = key === "ArrowDown" ? (active + 1) % count
        : active <= 0 ? count - 1 : active - 1;
      focusChoice(choices[next]);
      const row = document.getElementById(`context-action-${next}`);
      if (document.hasFocus()) row?.focus({ preventScroll: true });
      row?.scrollIntoView({ block: "nearest" });
    } else if (key === "Enter" && !repeat) {
      activate(enterTarget, active >= 0 && draftModeActive);
    }
    return true;
  }

  function keyDown(event: KeyboardEvent<HTMLElement>) {
    const { key } = event;
    if (key === "Escape" || key === "ArrowDown" || key === "ArrowUp" || key === "Enter") {
      if (handleMenuKey(key, event.repeat)) event.preventDefault();
    }
  }

  return (
    <main ref={panel} tabIndex={-1} className="launcher context-panel" aria-label="随境智能体路由" onKeyDown={keyDown}
      onPointerMove={(event) => {
        if (snapshot && event.pointerType === "mouse") {
          trackPointer({ contextId: snapshot.contextId, position: { x: event.clientX, y: event.clientY } });
        }
      }}
      onPointerLeave={() => { if (snapshot) trackPointer({ contextId: snapshot.contextId, position: null }); }}>
      <header className="context-panel-heading">
        {detected.summary ? `派给智能体 · ${detected.summary}` : "派给智能体"}
      </header>
      <div ref={actionList} className="context-actions" aria-busy={loading || busy} onScroll={syncPointerChoice}>
        <div ref={actionItems} className="context-action-items">
          {matches.map((match, index) => (
            <ContextActionRow
              key={match.id}
              id={match.id}
              index={index}
              title={match.title}
              detail={match.subtitle}
              source={match.reason}
              active={active === index}
              launcherActive={draftModeActive}
              disabled={busy}
              onFocus={focusChoice}
              icon={<ExtensionIcon dataUrl={agentIcon} />}
              onActivate={() => activate(index, false)}
              onOpenInLauncher={() => activate(index, true)}
            />
          ))}
          {!count && (
            <p className="context-empty" role="status">
              {loading ? "正在匹配可处理的智能体…" : "当前位置没有选中可派发给智能体的资源。"}
            </p>
          )}
        </div>
      </div>
      {error && <p className="context-message keyline-error-text" role="alert">{error}</p>}
    </main>
  );
}
