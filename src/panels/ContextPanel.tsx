import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import type { AgentProfile, Channel } from "../../packages/agent/protocol.ts";
import { matchContextAgents, type MatchedContextAgent } from "../shared/agent-context-routing";
import {
  selectInlineContextActions,
  type InlineContextQuickAction,
} from "../shared/context-quick-actions";
import { ExtensionIcon } from "../extensions/ExtensionIcon";
import agentIcon from "./agent-icon.svg";
import { ContextActionRow } from "./ContextActionRow";
import type { ContextHandoffTarget, ContextSnapshot } from "./context-handoff";
import "./context.css";

type MenuKey = "Escape" | "ArrowDown" | "ArrowUp" | "Enter";
type MenuPointer = { contextId: string; position: { x: number; y: number } | null };

interface InlineRunState {
  action: InlineContextQuickAction;
  status: "running" | "done" | "error";
  output: string;
  copied?: boolean;
  notice?: string;
}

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
  const [inlineRun, setInlineRun] = useState<InlineRunState | null>(null);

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
      setInlineRun(null);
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

  const inlineActions = useMemo(
    () => (snapshot ? selectInlineContextActions(detected.resources, snapshot.selectedText) : []),
    [detected.resources, snapshot],
  );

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
    if (!menu) return;

    const fit = () => {
      const list = actionList.current;
      const items = actionItems.current;
      let bounds: number[] | null = null;
      if (list && items && !inlineRun) {
        list.toggleAttribute("data-overlay-scrollbar", list.scrollHeight > list.clientHeight && list.clientWidth === list.offsetWidth);
        bounds = items.querySelector("button[data-choice]:enabled")
          ? [list.offsetLeft + list.clientLeft + items.offsetLeft, list.offsetTop + list.clientTop, items.offsetWidth, list.clientHeight]
          : null;
      }
      if (menu.offsetHeight > 0) resize(menu.offsetHeight, bounds);
    };
    fit();
    let frame = 0;
    const observer = new ResizeObserver(() => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(fit);
    });
    observer.observe(menu);
    if (actionList.current) observer.observe(actionList.current);
    if (actionItems.current) observer.observe(actionItems.current);
    return () => {
      observer.disconnect();
      cancelAnimationFrame(frame);
    };
  }, [snapshot, busy, matches.length, loading, inlineRun]);

  function syncPointerChoice() {
    if (inlineRun) return;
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
  }, [snapshot, matches, busy, inlineRun]);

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

  async function runInlineAction(action: InlineContextQuickAction) {
    if (!snapshot || !snapshot.selectedText?.trim()) return;
    const request = generation.current;
    const isCurrent = () => generation.current === request;
    const selectedText = snapshot.selectedText.trim();

    setError("");
    setInlineRun({ action, status: "running", output: "" });
    void invoke("focus_context_detail", { contextId: snapshot.contextId }).catch(() => {});

    if (action.kind === "background_task") {
      try {
        const firstLine = selectedText.split(/\r?\n/).find((l) => l.trim())?.trim() ?? "随境任务";
        const title = firstLine.length > 36 ? `${firstLine.slice(0, 36)}…` : firstLine;
        const text = snapshot.appName
          ? `来源应用：${snapshot.appName}\n\n请处理以下选中内容并交付结论：\n\n${selectedText}`
          : `请处理以下选中内容并交付结论：\n\n${selectedText}`;
        await invoke("agent_workspace_rpc", {
          method: "matter_create",
          args: {
            requestId: crypto.randomUUID(),
            title,
            text,
          },
        });
        if (!isCurrent()) return;
        setInlineRun({
          action,
          status: "done",
          output: `已创建后台任务「${title}」，伙伴正在后台自动推进，完成后将通过系统通知与桌宠提醒你。`,
        });
      } catch (failure) {
        if (!isCurrent()) return;
        setInlineRun({ action, status: "error", output: errorMessage(failure) });
      }
      return;
    }

    try {
      const res = await invoke<{ result: string }>("agent_workspace_rpc", {
        method: "context_quick_run",
        args: {
          actionId: action.id,
          text: selectedText,
          ...(snapshot.appName ? { appName: snapshot.appName } : {}),
        },
      });
      if (!isCurrent()) return;
      setInlineRun({
        action,
        status: "done",
        output: res?.result?.trim() || "未生成可用内容。",
      });
    } catch (failure) {
      if (!isCurrent()) return;
      setInlineRun({ action, status: "error", output: errorMessage(failure) });
    }
  }

  async function handleCopyInlineResult() {
    if (!inlineRun?.output) return;
    try {
      await invoke("copy_text", { text: inlineRun.output });
      setInlineRun((prev) => (prev ? { ...prev, copied: true, notice: "已复制到剪贴板" } : prev));
    } catch (failure) {
      setError(errorMessage(failure));
    }
  }

  async function handleReplaceSelection() {
    if (!inlineRun?.output) return;
    try {
      const pasted = await invoke<boolean>("context_replace_selection", { text: inlineRun.output });
      if (!pasted) {
        setInlineRun((prev) => (prev ? { ...prev, copied: true, notice: "已复制（开启辅助功能权限可自动替换）" } : prev));
      }
    } catch (failure) {
      setError(errorMessage(failure));
    }
  }

  function handleContinueInDesk() {
    if (!inlineRun || !snapshot) return;
    const promptText = `刚才通过「${inlineRun.action.label}」处理了以下内容，请继续帮我深化或完善：\n\n【原文】\n${snapshot.selectedText ?? ""}\n\n【当前结果】\n${inlineRun.output}`;
    void transfer({
      kind: "agent",
      promptText,
      sendImmediately: false,
    }).catch((failure) => setError(errorMessage(failure)));
  }

  function dismiss() {
    void invoke("dismiss_context").catch((failure: unknown) => { setError(errorMessage(failure)); });
  }

  function handleMenuKey(key: MenuKey, repeat = false) {
    if (key === "Escape") {
      if (!repeat) {
        if (inlineRun) setInlineRun(null);
        else dismiss();
      }
      return true;
    }
    if (inlineRun) return false;
    if (key === "ArrowDown" || key === "ArrowUp") {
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
    <main
      ref={panel}
      tabIndex={-1}
      className="launcher context-panel"
      data-inline-result={Boolean(inlineRun) || undefined}
      aria-label="随境智能体路由"
      onKeyDown={keyDown}
      onPointerMove={(event) => {
        if (snapshot && event.pointerType === "mouse") {
          trackPointer({ contextId: snapshot.contextId, position: { x: event.clientX, y: event.clientY } });
        }
      }}
      onPointerLeave={() => { if (snapshot) trackPointer({ contextId: snapshot.contextId, position: null }); }}
    >
      {inlineRun ? (
        <section className="context-inline-result" aria-label={`原地快办：${inlineRun.action.label}`}>
          <header className="context-inline-head">
            <button
              type="button"
              className="context-inline-back"
              onClick={() => setInlineRun(null)}
            >
              ← 返回
            </button>
            <span className="context-inline-title">{inlineRun.action.label}</span>
            {inlineRun.notice && <span className="context-inline-notice">{inlineRun.notice}</span>}
          </header>

          <div className="context-inline-body">
            {inlineRun.status === "running" ? (
              <div className="context-inline-loading">正在快速处理…</div>
            ) : inlineRun.status === "error" ? (
              <div className="context-inline-error">{inlineRun.output}</div>
            ) : (
              <div className="context-inline-output">{inlineRun.output}</div>
            )}
          </div>

          {inlineRun.status === "done" && (
            <footer className="context-inline-footer">
              {inlineRun.action.replaceable && (
                <button
                  type="button"
                  className="context-inline-btn is-primary"
                  onClick={() => { void handleReplaceSelection(); }}
                >
                  替换原文
                </button>
              )}
              {inlineRun.action.kind === "inline_ai" && (
                <button
                  type="button"
                  className="context-inline-btn"
                  onClick={() => { void handleCopyInlineResult(); }}
                >
                  {inlineRun.copied ? "已复制" : "复制"}
                </button>
              )}
              {inlineRun.action.kind === "inline_ai" ? (
                <button
                  type="button"
                  className="context-inline-btn"
                  onClick={handleContinueInDesk}
                >
                  转入指挥台
                </button>
              ) : (
                <button
                  type="button"
                  className="context-inline-btn is-primary"
                  onClick={dismiss}
                >
                  好的
                </button>
              )}
            </footer>
          )}
        </section>
      ) : (
        <>
          <header className="context-panel-heading">
            {detected.summary ? `随境快办 · ${detected.summary}` : "派给智能体"}
          </header>

          {inlineActions.length > 0 && (
            <div className="context-quick-strip" role="toolbar" aria-label="原地快办">
              {inlineActions.map((act) => (
                <button
                  key={act.id}
                  type="button"
                  className="context-quick-pill"
                  disabled={busy}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => { void runInlineAction(act); }}
                >
                  {act.label}
                </button>
              ))}
            </div>
          )}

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
              {!loading && matches.length === 0 && (
                <p className="context-empty">尚未配置可用智能体，请先在指挥台创建伙伴。</p>
              )}
            </div>
          </div>
          {error && <p className="context-message" role="alert">{error}</p>}
        </>
      )}
    </main>
  );
}
