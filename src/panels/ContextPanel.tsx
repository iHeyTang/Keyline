import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { executeRaycastCommand, menuCommandId, raycastMenuCommand, type PackageCommand, type PackageViewCommand,
  type RaycastMenuCommand } from "../extensions/commands";
import { ExtensionIcon } from "../extensions/ExtensionIcon";
import { ContextViewNavigation } from "../extensions/ExtensionViewHeader";
import { contextRegisteredActions, loadRegisteredExtensions, matchCommands, type RegisteredExtension } from "../extensions/registry";
import { ExtensionView } from "../extensions/raycast/ExtensionView";
import { closeExtensionSession } from "../extensions/raycast/session";
import type { ExtensionCommand, OpenView, ViewAction } from "../extensions/raycast/types";
import type { JsonValue } from "../../packages/sdk/index.js";
import type { QuickAction } from "../../packages/agent/protocol.ts";
import { renderQuickActionPrompt, runQuickTransform } from "../shared/quick-tools";
import agentIcon from "./agent-icon.svg";
import { ContextActionRow } from "./ContextActionRow";
import { readContextSelection, type ContextHandoffTarget, type ContextSnapshot } from "./context-handoff";
import { contextPreferenceScopes, createCommandUse, keepCommandOrder, rankCommands, useCommandPreferences,
  type CommandUse } from "../shared/command-preferences";
import "./context.css";

const agentChoice = "context-agent";

type MenuKey = "Escape" | "ArrowDown" | "ArrowUp" | "Enter";
type MenuPointer = { contextId: string; position: { x: number; y: number } | null };

function errorMessage(error: unknown) {
  return typeof error === "string" ? error : "操作失败，请重试。";
}

export function ContextPanel() {
  const [snapshot, setSnapshot] = useState<ContextSnapshot | null>(null);
  const [commands, setCommands] = useState<ExtensionCommand[]>([]);
  const [registeredActions, setRegisteredActions] = useState<PackageCommand[]>([]);
  const [quickActions, setQuickActions] = useState<QuickAction[]>([]);
  const [registeredView, setRegisteredView] = useState<PackageViewCommand | null>(null);
  const [view, setView] = useState<OpenView | null>(null);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ id: string; text: string }>();
  const [error, setError] = useState("");
  const [handoffError, setHandoffError] = useState("");
  const [loading, setLoading] = useState(true);
  const [activeId, setActiveId] = useState<string>();
  const [launcherActive, setLauncherActive] = useState(false);
  const [lockedOrder, setLockedOrder] = useState<string[]>();
  const panel = useRef<HTMLElement>(null);
  const actionList = useRef<HTMLDivElement>(null);
  const actionItems = useRef<HTMLDivElement>(null);
  const pointer = useRef<MenuPointer | null>(null);
  const generation = useRef(0);
  const pending = useRef(false);
  const { history, refresh: refreshPreferences, record: recordUse, beginDetail, stopDetail,
    detailReady, currentDetail, recordDetail } = useCommandPreferences();
  const showingDetail = view !== null || registeredView !== null;
  const onPassiveKey = useEffectEvent(({ contextId, key }: { contextId: string; key: MenuKey }) => {
    if (!showingDetail && contextId === snapshot?.contextId) handleMenuKey(key);
  });
  const onPassivePointer = useEffectEvent((event: MenuPointer) => {
    if (showingDetail || (snapshot && event.contextId !== snapshot.contextId)) return;
    trackPointer(event);
  });

  useEffect(() => {
    let mounted = true;
    let matching: AbortController | undefined;
    let registrations: Promise<RegisteredExtension[]> | undefined;
    const listeners: UnlistenFn[] = [];
    const keep = (unlisten: UnlistenFn) => mounted ? listeners.push(unlisten) : unlisten();
    const invalidateRegistrations = () => { registrations = undefined; };
    const clear = () => {
      matching?.abort();
      stopDetail();
      ++generation.current;
      pending.current = false;
      setBusy(false);
      setSnapshot(null);
      setCommands([]);
      setRegisteredActions([]);
      setQuickActions([]);
      setView(null);
      setFeedback(undefined);
      setError("");
      setHandoffError("");
      pointer.current = null;
      setActiveId(undefined);
      setLauncherActive(false);
      setLockedOrder(undefined);
      setRegisteredView(null);
    };
    async function readContext() {
      clear();
      setLoading(true);
      const request = generation.current;
      const controller = new AbortController();
      matching = controller;
      const isCurrent = () => mounted && generation.current === request;
      try {
        const next = await invoke<ContextSnapshot | null>("context_snapshot");
        if (!isCurrent() || !next) return;
        setSnapshot(next);
        registrations ??= loadRegisteredExtensions();
        await Promise.allSettled([
          refreshPreferences(),
          invoke<ExtensionCommand[]>("context_actions").then(
            (commands) => { if (isCurrent()) setCommands(commands); },
            (failure: unknown) => { if (isCurrent()) setError(errorMessage(failure)); },
          ),
          invoke<QuickAction[]>("agent_workspace_rpc", {
            method: "quick_actions_list",
            args: { surface: "context" },
          }).then(
            (list) => { if (isCurrent() && Array.isArray(list)) setQuickActions(list); },
            () => { /* Optional when agent worker is not yet warm. */ },
          ),
          registrations.then(async (extensions) => {
            const includeImage = extensions.some(({ manifest, matcherSource }) => matcherSource && manifest.contextInputs?.includes("selectedImage"));
            const context = await readContextSelection(next, includeImage);
            if (!isCurrent()) return;
            return matchCommands(extensions, { kind: "context", input: context }, (matches) => {
              if (isCurrent()) setRegisteredActions(contextRegisteredActions(extensions, context, matches));
            }, controller.signal);
          }),
        ]);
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
      listen("keyline-extensions-changed", invalidateRegistrations).then(keep),
      listen("ai-config-changed", invalidateRegistrations).then(keep),
    ]).then(() => { if (mounted) return readContext(); }).catch((failure: unknown) => {
      if (mounted) {
        setLoading(false);
        setError(errorMessage(failure));
      }
    });
    return () => {
      mounted = false;
      matching?.abort();
      listeners.forEach((unlisten) => unlisten());
    };
  }, [refreshPreferences, stopDetail]);

  useEffect(() => {
    if (!showingDetail && document.hasFocus()) panel.current?.focus();
  }, [showingDetail]);

  useLayoutEffect(() => {
    if (!snapshot) return;
    const resize = (height: number | null, actionBounds: number[] | null) => {
      void invoke("set_context_panel_height", { contextId: snapshot.contextId, height, actionBounds }).catch(() => {});
    };
    if (showingDetail) {
      resize(null, null);
      return;
    }
    const menu = panel.current;
    const list = actionList.current;
    const items = actionItems.current;
    if (!menu || !list || !items) return;

    const fit = () => {
      // Overlay scrollbars paint on top of the content. Classic scrollbars already reserve their own width.
      list.toggleAttribute("data-overlay-scrollbar", list.scrollHeight > list.clientHeight && list.clientWidth === list.offsetWidth);
      // Use the visible row area for the native hand cursor, excluding the scrollbar and shadow.
      const bounds = items.querySelector("button[data-choice]:enabled")
        ? [list.offsetLeft + list.clientLeft + items.offsetLeft, list.offsetTop + list.clientTop, items.offsetWidth, list.clientHeight] : null;
      if (menu.offsetHeight > 0) resize(menu.offsetHeight, bounds);
    };
    fit();
    // Reserving the overlay gutter can rewrap a row. Apply those layout writes outside observer delivery.
    let frame = 0;
    const observer = new ResizeObserver(() => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(fit);
    });
    observer.observe(menu);
    observer.observe(list);
    observer.observe(items);
    return () => { observer.disconnect(); cancelAnimationFrame(frame); };
  }, [snapshot, showingDetail, busy, registeredActions.length, commands.length, quickActions.length]);

  useEffect(() => {
    if (!feedback) return;
    const timer = window.setTimeout(() => setFeedback(undefined), 1600);
    return () => window.clearTimeout(timer);
  }, [feedback]);

  const candidates = useMemo(() => [...registeredActions, ...commands.map((command) => raycastMenuCommand(command, "context"))],
    [registeredActions, commands]);
  const scopes = useMemo(() => snapshot ? contextPreferenceScopes(snapshot, candidates, registeredActions, !loading) : [],
    [snapshot, candidates, registeredActions, loading]);
  const actions = useMemo(() => lockedOrder ? keepCommandOrder(candidates, lockedOrder) : rankCommands(candidates, scopes, history),
    [candidates, lockedOrder, scopes, history]);
  const matchingQuickActions = useMemo(() => {
    if (!snapshot) return [];
    const text = snapshot.selectedText?.trim() ?? "";
    const hasText = Boolean(text);
    const hasImage = Boolean(snapshot.selectedImage);
    const hasFiles = Boolean(snapshot.selectedFiles?.length);
    const looksLikeJson = (text.startsWith("{") && text.endsWith("}")) || (text.startsWith("[") && text.endsWith("]"));
    return quickActions.filter((qa) => {
      if (!qa.showInContext) return false;
      if (qa.kind === "transform_copy" && (qa.transform === "json_format" || qa.transform === "json_minify") && !looksLikeJson) {
        return false;
      }
      if (qa.acceptsInput === "text") return hasText;
      if (qa.acceptsInput === "image") return hasImage;
      if (qa.acceptsInput === "any") return hasText || hasImage || hasFiles;
      return true;
    }).slice(0, 4);
  }, [quickActions, snapshot]);

  const canAskAgent = Boolean(snapshot && (snapshot.selectedText?.trim() || snapshot.selectedImage || snapshot.selectedFiles?.length));
  const choices = [
    ...actions.map(menuCommandId),
    ...matchingQuickActions.map((qa) => `qa:${qa.id}`),
    ...(canAskAgent ? [agentChoice] : []),
  ];
  const count = choices.length;
  const active = choices.indexOf(activeId ?? "");
  const enterTarget = Math.max(0, active);

  useLayoutEffect(() => {
    if (!lockedOrder) return;
    const visible = actions.map(menuCommandId);
    if (visible.length !== lockedOrder.length || visible.some((id, index) => id !== lockedOrder[index])) {
      setLockedOrder(visible);
    }
  }, [actions, lockedOrder]);

  function lockOrder() {
    if (!lockedOrder && count > 0) setLockedOrder(actions.map(menuCommandId));
  }

  function syncPointerChoice() {
    const last = pointer.current;
    if (!last || last.contextId !== snapshot?.contextId || !panel.current) return;
    const pos = last.position;
    const row = pos && document.elementFromPoint(pos.x, pos.y)?.closest<HTMLButtonElement>("button[data-choice]:enabled");
    const choice = row && panel.current.contains(row) ? row.dataset.choice : undefined;
    if (choice) lockOrder();
    setActiveId(choice);
    setLauncherActive(Boolean(choice && row?.dataset.part === "launcher"));
  }

  function trackPointer(event: MenuPointer) {
    pointer.current = event;
    syncPointerChoice();
  }

  // Matching extensions can insert rows under a pointer that is already inside the menu.
  const refreshPointerChoice = useEffectEvent(syncPointerChoice);
  useLayoutEffect(() => {
    refreshPointerChoice();
  }, [snapshot, actions, canAskAgent, busy]);

  function focusChoice(id: string, launcher = false) {
    pointer.current = null;
    lockOrder();
    setActiveId(id);
    setLauncherActive(launcher);
  }

  async function action(work: (isCurrent: () => boolean) => Promise<void>) {
    if (pending.current || !snapshot) return;
    pending.current = true;
    const request = generation.current;
    const isCurrent = () => generation.current === request;
    setBusy(true);
    setError("");
    setFeedback(undefined);
    try {
      await work(isCurrent);
    } catch (failure) {
      if (isCurrent()) setError(errorMessage(failure));
    } finally {
      if (isCurrent()) {
        pending.current = false;
        setBusy(false);
      }
    }
  }

  function transfer(target: ContextHandoffTarget) {
    return invoke<void>("open_context_in_launcher", { contextId: snapshot?.contextId, target });
  }

  function run(command: ExtensionCommand, viewAction?: ViewAction, entry?: RaycastMenuCommand, selection?: CommandUse, inLauncher = false) {
    if (!snapshot) return;
    const existingUse = currentDetail();
    void action(async (isCurrent) => {
      const result = await executeRaycastCommand(command, { surface: "context", action: viewAction, openView: view });
      if (viewAction && !result.view?.result.confirmation) recordUse(existingUse);
      else if (!result.view) recordUse(selection);
      if (result.view && entry && isCurrent()) {
        try {
          if (inLauncher) {
            await transfer({ kind: "raycast", view: result.view });
            recordUse(selection);
            return;
          }
          await invoke("focus_context_detail", { contextId: snapshot.contextId });
        } catch (failure) {
          await closeExtensionSession(result.view.session).catch(() => {});
          throw failure;
        }
      }
      if (!isCurrent()) {
        if (result.view) await closeExtensionSession(result.view.session);
        return;
      }
      if (result.view) {
        setView(result.view);
        if (entry) {
          beginDetail(selection);
          detailReady();
        }
      } else if (result.message && entry) {
        setFeedback({ id: menuCommandId(entry), text: result.message });
      }
    });
  }

  function activate(index: number, deliberate: boolean, inLauncher = false) {
    if (pending.current || !snapshot) return;
    const qaStart = actions.length;
    const qaEnd = qaStart + matchingQuickActions.length;
    if (index >= qaStart && index < qaEnd) {
      const qa = matchingQuickActions[index - qaStart];
      if (!qa) return;
      const choiceId = `qa:${qa.id}`;
      if (qa.kind === "transform_copy" && qa.transform) {
        void action(async (isCurrent) => {
          const { output, feedback: msg } = runQuickTransform(qa.transform!, snapshot.selectedText ?? "");
          await invoke("copy_text", { text: output });
          if (isCurrent()) setFeedback({ id: choiceId, text: msg });
        });
        return;
      }
      if (qa.kind === "extension" && qa.extensionId) {
        void action(() => transfer({
          kind: "registered",
          command: { extensionId: qa.extensionId!, id: "main", title: qa.title, layout: "result" },
        }));
        return;
      }
      if (qa.kind === "agent_prompt") {
        const promptText = renderQuickActionPrompt(qa.promptTemplate ?? "{{input}}", snapshot.selectedText ?? "");
        void action(() => transfer({
          kind: "agent",
          agentId: qa.agentId,
          channelId: qa.channelId,
          promptText,
          sendImmediately: qa.autoSend,
        }));
        return;
      }
      return;
    }
    if (canAskAgent && index === qaEnd) {
      void action(() => transfer({ kind: "agent" }));
      return;
    }
    const selected = actions[index];
    if (!selected) return;
    lockOrder();
    const selection = createCommandUse(selected, scopes, actions.length, deliberate);
    if (inLauncher && selected.kind === "registered") {
      const command = "open" in selected ? selected.open : selected.mainView;
      void action(async () => {
        await transfer({ kind: "registered", command });
        recordUse(selection);
      });
    } else if ("run" in selected) {
      void action(async (isCurrent) => {
        const text = await selected.run();
        recordUse(selection);
        if (isCurrent() && text) setFeedback({ id: menuCommandId(selected), text });
      });
    } else if ("open" in selected) {
      void action(async (isCurrent) => {
        await invoke("focus_context_detail", { contextId: snapshot.contextId });
        if (!isCurrent()) return;
        beginDetail(selection);
        setRegisteredView(selected);
      });
    } else {
      run(selected.command, undefined, selected, selection, inLauncher);
    }
  }

  function dismiss() {
    void invoke("dismiss_context").catch((failure: unknown) => { setError(errorMessage(failure)); });
  }

  function openLauncher(capture?: () => JsonValue | undefined | Promise<JsonValue | undefined>) {
    if (!snapshot) return;
    const selection = currentDetail();
    void action(async (isCurrent) => {
      setHandoffError("");
      try {
        let target: ContextHandoffTarget;
        if (registeredView) target = { kind: "registered", command: registeredView.open, state: await capture?.() };
        else if (view) target = { kind: "raycast", view };
        else return;
        if (isCurrent()) {
          await transfer(target);
          recordUse(selection);
        }
      } catch (failure) {
        if (isCurrent()) setHandoffError(errorMessage(failure));
      }
    });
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
      activate(enterTarget, active >= 0, active >= 0 && launcherActive);
    }
    return true;
  }

  function keyDown(event: KeyboardEvent<HTMLElement>) {
    const { key } = event;
    if (key === "Escape" || key === "ArrowDown" || key === "ArrowUp" || key === "Enter") {
      if (handleMenuKey(key, event.repeat)) event.preventDefault();
    }
  }

  const navigation = { openLauncher, disabled: busy || !snapshot, error: handoffError };

  if (registeredView) {
    return <ContextViewNavigation value={navigation}>
      {registeredView.render({ surface: "context", onReady: detailReady,
        onUse: recordDetail, onBack: () => {
        if (!pending.current) {
          stopDetail();
          setRegisteredView(null);
        }
      } })}
    </ContextViewNavigation>;
  }
  if (view) {
    return <ContextViewNavigation value={navigation}>
      <ExtensionView view={view} busy={busy} error={error}
        onBack={() => {
          stopDetail();
          void action(async (isCurrent) => {
            await closeExtensionSession(view.session);
            if (isCurrent()) setView(null);
          });
        }}
        onAction={(request) => run(view.command, request)}
        onCancelConfirmation={() => setView((current) => current && ({
          ...current, result: { ...current.result, confirmation: undefined },
        }))} />
    </ContextViewNavigation>;
  }

  return (
    <main ref={panel} tabIndex={-1} className="launcher context-panel" aria-label="随境操作" onKeyDown={keyDown}
      onPointerMove={(event) => {
        if (snapshot && event.pointerType === "mouse") {
          trackPointer({ contextId: snapshot.contextId, position: { x: event.clientX, y: event.clientY } });
        }
      }}
      onPointerLeave={() => { if (snapshot) trackPointer({ contextId: snapshot.contextId, position: null }); }}>
      <header className="context-panel-heading">随境操作</header>
      <div ref={actionList} className="context-actions" aria-busy={loading || busy} onScroll={syncPointerChoice}>
        <div ref={actionItems} className="context-action-items">
          {actions.map((entry, index) => {
            const id = menuCommandId(entry);
            const canOpen = entry.kind === "registered" || entry.command.mode === "view";
            return <ContextActionRow key={id} id={id} index={index} title={entry.name} detail={entry.detail}
              source={entry.location} feedback={feedback?.id === id ? feedback.text : undefined}
              active={active === index} launcherActive={launcherActive} disabled={busy} onFocus={focusChoice}
              icon={entry.swatch ? <span className="context-color-swatch" style={{ backgroundColor: entry.swatch }} />
                : <ExtensionIcon dataUrl={entry.iconDataUrl} />}
              onActivate={(fromPointer) => activate(index, fromPointer || active >= 0)}
              onOpenInLauncher={canOpen ? () => activate(index, true, true) : undefined} />;
          })}
          {matchingQuickActions.map((qa, offset) => {
            const index = actions.length + offset;
            const id = `qa:${qa.id}`;
            const source = qa.kind === "transform_copy" ? "秒执行" : qa.kind === "extension" ? "小工具" : "快捷动作";
            return <ContextActionRow key={id} id={id} index={index} title={qa.title} detail={qa.description || undefined}
              source={source} feedback={feedback?.id === id ? feedback.text : undefined}
              active={active === index} launcherActive={launcherActive} disabled={busy} onFocus={focusChoice}
              icon={<ExtensionIcon dataUrl={agentIcon} />}
              onActivate={(fromPointer) => activate(index, fromPointer || active >= 0)}
              onOpenInLauncher={qa.kind !== "transform_copy" ? () => activate(index, true, true) : undefined} />;
          })}
          {canAskAgent && <ContextActionRow id={agentChoice} index={actions.length + matchingQuickActions.length} title="Agent" source="Keyline"
            active={active === actions.length + matchingQuickActions.length} launcherActive={launcherActive} disabled={busy} onFocus={focusChoice}
            icon={<ExtensionIcon dataUrl={agentIcon} />} onActivate={() => activate(actions.length + matchingQuickActions.length, true)}
            onOpenInLauncher={() => activate(actions.length + matchingQuickActions.length, true, true)} />}
          {!count && <p className="context-empty" role="status">{loading ? "正在读取当前位置…" : "当前位置没有可用操作。"}</p>}
        </div>
      </div>
      {error && <p className="context-message keyline-error-text" role="alert">{error}</p>}
    </main>
  );
}
