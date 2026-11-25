import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { ExtensionActionBar } from "../ExtensionActionBar";
import { ExtensionConfirmation } from "../ExtensionConfirmation";
import { ExtensionViewHeader } from "../ExtensionViewHeader";
import { useExtensionEscape } from "../useExtensionEscape";
import type { ListAction, OpenView, ViewAction } from "./types";
import "./view.css";

interface Props {
  view: OpenView;
  pinned?: boolean;
  busy: boolean;
  error: string;
  onBack: () => void;
  onAction: (action: ViewAction) => void;
  onCancelConfirmation: () => void;
}

function matchesShortcut(event: KeyboardEvent<HTMLElement>, shortcut: ListAction["shortcut"]) {
  if (!shortcut || event.key.toLowerCase() !== shortcut.key.toLowerCase()) return false;
  return event.ctrlKey === shortcut.modifiers.includes("ctrl")
    && event.shiftKey === shortcut.modifiers.includes("shift")
    && event.altKey === (shortcut.modifiers.includes("alt") || shortcut.modifiers.includes("opt"))
    && event.metaKey === (shortcut.modifiers.includes("cmd") || shortcut.modifiers.includes("windows"));
}

function actionKeys(shortcut: ListAction["shortcut"]) {
  if (!shortcut) return;
  const labels: Record<string, string> = navigator.platform.startsWith("Mac")
    ? { cmd: "⌘", ctrl: "⌃", shift: "⇧", alt: "⌥", opt: "⌥" }
    : { cmd: "Win", windows: "Win", ctrl: "Ctrl", shift: "Shift", alt: "Alt", opt: "Alt" };
  return [...shortcut.modifiers.map((modifier) => labels[modifier] ?? modifier), shortcut.key.toUpperCase()];
}

export function ExtensionView({ view, pinned, busy, error, onBack, onAction, onCancelConfirmation }: Props) {
  const [query, setQuery] = useState("");
  const [selection, setSelection] = useState("");
  const [actionsOpen, setActionsOpen] = useState(false);
  const [pendingAction, setPendingAction] = useState<ViewAction | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const list = view.result.view!;
  const confirmation = view.result.confirmation;
  const results = useMemo(() => {
    const value = query.normalize("NFKC").toLocaleLowerCase().trim();
    if (!list.filtering || !value) return list.items;
    return list.items.filter((item) =>
      [item.title, item.subtitle ?? "", ...item.keywords].join(" ").normalize("NFKC").toLocaleLowerCase().includes(value));
  }, [list, query]);
  const selected = results.find((item) => item.id === selection) ?? results[0];
  const actions = selected?.actions ?? [];

  useEffect(() => { input.current?.focus(); }, []);
  useEffect(() => {
    if (selected) document.getElementById(`view-item-${selected.id}`)?.scrollIntoView({ block: "nearest" });
  }, [selected]);
  useEffect(() => {
    if (!confirmation && !busy && !actionsOpen) input.current?.focus();
  }, [confirmation, busy, actionsOpen]);

  function activate(action: ListAction) {
    if (!selected || busy) return;
    const request = { item: selected.id, title: action.title, revision: view.result.revision };
    setPendingAction(request);
    setActionsOpen(false);
    onAction(request);
  }

  useExtensionEscape(() => {
    if (busy) return;
    if (confirmation) onCancelConfirmation();
    else if (actionsOpen) setActionsOpen(false);
    else onBack();
  });

  function handleKeys(event: KeyboardEvent<HTMLElement>) {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (busy || confirmation) return;
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "k" && !event.altKey && !event.shiftKey) return;
    const shortcut = actions.find((action) => matchesShortcut(event, action.shortcut));
    if (shortcut) {
      event.preventDefault();
      if (!event.repeat) activate(shortcut);
      return;
    }
    if (actionsOpen || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (!results.length) return;
      const index = results.indexOf(selected);
      const step = event.key === "ArrowDown" ? 1 : -1;
      setSelection(results[(index + step + results.length) % results.length].id);
    } else if (event.key === "Enter" && event.target === input.current && actions[0]) {
      event.preventDefault();
      if (!event.repeat) activate(actions[0]);
    }
  }

  return (
    <main className="launcher extension-view" onKeyDown={handleKeys}>
      <ExtensionViewHeader title={view.command.name} onBack={onBack} pinned={pinned} backDisabled={busy && !pinned} />
      <div className="view-search">
        <input
          ref={input}
          role="combobox"
          aria-label="搜索历史"
          aria-controls="view-results"
          aria-expanded={results.length > 0}
          aria-activedescendant={selected ? `view-item-${selected.id}` : undefined}
          value={query}
          onChange={(event) => { setQuery(event.target.value); setSelection(""); }}
          placeholder={list.placeholder}
          spellCheck={false}
          autoComplete="off"
        />
        <span role="status">{results.length} 条记录</span>
      </div>
      <div className="app-list history-list" id="view-results" role="listbox" aria-label="历史记录">
        {results.map((item) => (
          <div
            key={item.id}
            id={`view-item-${item.id}`}
            className="app-row history-row"
            role="option"
            aria-selected={selected?.id === item.id}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => { setSelection(item.id); setActionsOpen(false); input.current?.focus(); }}
            onDoubleClick={() => {
              if (!busy && item.actions[0]) {
                setPendingAction({ item: item.id, title: item.actions[0].title, revision: view.result.revision });
                onAction({ item: item.id, title: item.actions[0].title, revision: view.result.revision });
              }
            }}
          >
            <span className="history-content">
              <span className="history-value">{item.title}</span>
              <span className="history-metadata">
                {item.subtitle && <span>{item.subtitle}</span>}
                {item.accessories.map((accessory, index) => (
                  <span key={index} title={accessory.tooltip}>
                    {accessory.text || (accessory.date ? new Date(accessory.date).toLocaleString() : "")}
                  </span>
                ))}
              </span>
            </span>
          </div>
        ))}
        {results.length === 0 && <div className="empty-state" role="status">{query ? "没有匹配的记录。" : list.emptyTitle}</div>}
      </div>
      <ExtensionActionBar
        primary={actions[0] && { title: actions[0].title, keys: ["↵"], disabled: busy || Boolean(confirmation),
          onSelect: () => activate(actions[0]) }}
        status={error ? <span role="alert">{error}</span>
          : busy || view.result.message ? <span role="status">{busy ? "正在处理…" : view.result.message}</span>
            : view.command.location}
        menu={{ open: actionsOpen, onOpenChange: setActionsOpen, disabled: busy || Boolean(confirmation),
          groups: [{ actions: actions.map((action) => ({ title: action.title, destructive: action.style === "destructive",
            keys: actionKeys(action.shortcut), onSelect: () => activate(action) })) }],
        }} />
      {confirmation && pendingAction && (
        <ExtensionConfirmation title={confirmation.title} message={confirmation.message} confirmLabel={confirmation.primaryTitle}
          busy={busy} onCancel={onCancelConfirmation} onConfirm={() => onAction({ ...pendingAction, confirmed: true })} />
      )}
    </main>
  );
}
