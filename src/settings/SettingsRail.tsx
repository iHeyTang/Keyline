import { useProviderUis } from "../plugins/provider-ui";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { KeylinePluginRecord } from "../../packages/agent/protocol.ts";
import { getPlatformLabels } from "../plugins/connector-catalog";
import { trFor, useI18n } from "../shared/i18n";
import { getSettingsGroups, searchSettings, type SettingsEntry, type SettingsLocation, type SettingsPageId } from "./settings-navigation";

function catalogTargets(plugins: KeylinePluginRecord[]) {
  const zh = getPlatformLabels((cn, en) => trFor("zh-CN", cn, en));
  const en = getPlatformLabels((cn, en) => trFor("en-US", cn, en));
  const installed: SettingsEntry[] = [];
  const connections = Object.keys(zh).map(id => ["platform:" + id, zh[id], en[id], id] as const);
  for (const { slug, enabled, manifest, connectorPlatforms } of plugins) {
    const standalone = manifest.contributes.accounts?.some(account => account.mcpUrl);
    if (!enabled || (!standalone && !connectorPlatforms?.length)) {
      installed.push(["plugin:" + slug, manifest.name, manifest.name, slug]);
      continue;
    }
    for (const platform of connectorPlatforms ?? []) {
      connections.push(["platform:" + platform, manifest.name, manifest.name, platform]);
    }
    if (standalone) {
      connections.push(["plugin-account:" + slug, manifest.name, manifest.name, slug]);
    }
  }
  return { connections, plugins: installed };
}

export function SettingsRail({ page, onNavigate }: {
  page: SettingsPageId;
  onNavigate: (page: SettingsPageId, target?: string) => void;
}) {
  const { locale, tr } = useI18n();
  const groups = useMemo(() => getSettingsGroups(locale), [locale]);
  const [query, setQuery] = useState("");
  const [index, setIndex] = useState(0);
  const [plugins, setPlugins] = useState<KeylinePluginRecord[]>([]);
  const searching = !!query.trim();
  const list = useRef<HTMLElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const listId = useId();
  const providerEntries = useProviderUis();
  const targets = useMemo(() => catalogTargets(plugins), [plugins,providerEntries]);
  const results = searching ? searchSettings(query, locale, targets) : [];
  const selected = Math.min(index, results.length - 1);

  useEffect(() => {
    if (!searching || !isTauri()) return;
    let cancelled = false;
    void invoke<KeylinePluginRecord[]>("agent_workspace_rpc", { method: "plugins_list", args: {} })
      .then(records => { if (!cancelled && Array.isArray(records)) setPlugins(records); })
      .catch(() => {}); // Built-in settings are searchable even when the agent is offline.
    return () => { cancelled = true; };
  }, [searching]);

  useLayoutEffect(() => {
    list.current?.querySelector(searching ? '[aria-selected="true"]' : '[aria-current="page"]')
      ?.scrollIntoView({ block: "nearest" });
  }, [page, searching, selected, query]);

  function navigate(next: SettingsPageId, target?: string) {
    setQuery("");
    setIndex(0);
    onNavigate(next, target);
  }

  return (
    <aside className="pp-settings-rail" aria-label={tr("系统设置分类", "Settings categories")}>
      <div className="pp-settings-search">
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
          <circle cx="6.8" cy="6.8" r="4.7" /><path d="m10.4 10.4 3.5 3.5" strokeLinecap="round" />
        </svg>
        <input ref={input} role="combobox" aria-expanded={searching} aria-controls={searching ? listId : undefined}
          aria-activedescendant={selected >= 0 ? listId + selected : undefined}
          placeholder={tr("搜索设置", "Search settings")} aria-label={tr("搜索设置", "Search settings")}
          value={query} onChange={event => { setQuery(event.target.value); setIndex(0); }}
          onKeyDown={event => {
            if (!query || event.nativeEvent.isComposing || event.keyCode === 229) return;
            if (event.key === "Escape") setQuery("");
            else if (!results.length) return;
            else if (event.key === "ArrowDown") setIndex((selected + 1) % results.length);
            else if (event.key === "ArrowUp") setIndex((selected + results.length - 1) % results.length);
            else if (event.key === "Enter") navigate(results[selected].page, results[selected].target);
            else return;
            event.preventDefault();
            event.stopPropagation();
          }} />
        {query && <button type="button" aria-label={tr("清空搜索", "Clear search")}
          onClick={() => { setQuery(""); input.current?.focus(); }}>×</button>}
      </div>
      <nav className="pp-settings-rail-scroll" ref={list}>
        {searching ? (
          <div className="pp-settings-nav-group" id={listId} role="listbox" aria-label={tr("搜索结果", "Search results")}>
            {!results.length && <span className="pp-settings-nav-title" role="status">{tr("未找到相关设置", "No matching settings")}</span>}
            {results.map(({ page, target, label, section }, i) => (
              <button key={page + ":" + target} type="button" role="option" id={listId + i}
                aria-selected={selected === i} className="pp-settings-nav-item pp-settings-result"
                onClick={() => navigate(page, target)}>
                <SettingsNavIcon kind={page} />
                <span>{label}<small>{section}</small></span>
              </button>
            ))}
          </div>
        ) : groups.map(group => (
          <div key={group.title} className="pp-settings-nav-group">
            <div className="pp-settings-nav-title">{group.title}</div>
            {group.items.map(item => (
              <button key={item.id} type="button" className="pp-settings-nav-item"
                aria-current={page === item.id ? "page" : undefined} onClick={() => navigate(item.id)}>
                <SettingsNavIcon kind={item.id} />
                <span>{item.label}</span>
              </button>
            ))}
          </div>
        ))}
      </nav>
    </aside>
  );
}

// Suspense and IPC-backed lists can mount the destination after the page itself.
export function useSettingsJump(location: SettingsLocation) {
  const scroll = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const root = scroll.current;
    if (!root) return;
    root.scrollTop = 0;
    const { target } = location;
    if (!target) return;
    let highlighted: HTMLElement | null = null;
    let timer: number;
    const selector = '[data-settings-target="' + CSS.escape(target) + '"]';
    const reveal = () => {
      const element = root.querySelector<HTMLElement>(selector);
      if (!element) return;
      observer.disconnect();
      window.clearTimeout(timer);
      highlighted = element;
      element.classList.add("pp-settings-highlight");
      element.scrollIntoView({ block: element.offsetHeight > root.clientHeight ? "start" : "center" });
      timer = window.setTimeout(() => element.classList.remove("pp-settings-highlight"), 1800);
    };
    const observer = new MutationObserver(reveal);
    observer.observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ["data-settings-target"] });
    timer = window.setTimeout(() => observer.disconnect(), 8000);
    reveal();
    return () => {
      observer.disconnect();
      window.clearTimeout(timer);
      highlighted?.classList.remove("pp-settings-highlight");
    };
  }, [location]);
  return scroll;
}

function SettingsNavIcon({ kind }: { kind: SettingsPageId }) {
  switch (kind) {
    case "partner":
      return (
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M8 2.2 9.4 5.8 13 7.2 9.4 8.6 8 12.2 6.6 8.6 3 7.2 6.6 5.8 8 2.2Z" />
          <path d="M12.4 10.8v2.4M11.2 12h2.4" />
        </svg>
      );
    case "general":
      return (
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M2 4h3m3 0h6M2 12h6m3 0h3" />
          <circle cx="6.5" cy="4" r="1.5" /><circle cx="9.5" cy="12" r="1.5" />
        </svg>
      );
    case "account":
      return (
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <circle cx="8" cy="5.4" r="2.6" />
          <path d="M3.2 13.4a4.8 4.8 0 0 1 9.6 0" />
        </svg>
      );
    case "services":
      return (
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <rect x="1.5" y="3" width="13" height="10" rx="2.2" />
          <path d="M4 6.5h3M4 9.5h2M11 6.4v3.2M9.4 8h3.2" />
        </svg>
      );
    case "runtimes":
      return (
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <rect x="2.2" y="2.8" width="11.6" height="10.4" rx="2.2" />
          <path d="m5.2 6.4 1.8 1.6-1.8 1.6M8.3 9.6h2.4" />
        </svg>
      );
    case "skills":
      return (
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M8 2.4 2.5 5.3 8 8.2l5.5-2.9L8 2.4Z" />
          <path d="M2.5 8.1 8 11l5.5-2.9" />
          <path d="M2.5 10.9 8 13.8l5.5-2.9" />
        </svg>
      );
    case "plugins":
      return (
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M6.2 2.6v2.2M9.8 2.6v2.2M4 4.8h8v3.1a4 4 0 0 1-8 0V4.8ZM8 11.9v1.9" />
        </svg>
      );
    case "mcp":
      return (
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <rect x="2.3" y="2.3" width="4.6" height="4.6" rx="1.1" />
          <rect x="9.1" y="2.3" width="4.6" height="4.6" rx="1.1" />
          <rect x="2.3" y="9.1" width="4.6" height="4.6" rx="1.1" />
          <rect x="9.1" y="9.1" width="4.6" height="4.6" rx="1.1" />
        </svg>
      );
    case "connections":
      return (
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M6.4 9.6 9.6 6.4" />
          <path d="M7.2 4.8 8.6 3.4a2.6 2.6 0 0 1 3.7 3.7l-1.4 1.4" />
          <path d="M8.8 11.2 7.4 12.6a2.6 2.6 0 1 1-3.7-3.7l1.4-1.4" />
        </svg>
      );
    case "browser":
      return (
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <circle cx="8" cy="8" r="5.6" />
          <path d="M2.6 8h10.8M8 2.4c1.55 1.5 2.4 3.45 2.4 5.6S9.55 12.1 8 13.6C6.45 12.1 5.6 10.15 5.6 8S6.45 3.9 8 2.4Z" />
        </svg>
      );
    case "appearance":
      return (
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M8 2.2a5.8 5.8 0 1 0 0 11.6c1 0 1.6-.6 1.6-1.35 0-.42-.18-.72-.38-.96-.2-.24-.32-.5-.32-.84a1.1 1.1 0 0 1 1.1-1.1h1.25A2.55 2.55 0 0 0 13.8 7c0-2.65-2.6-4.8-5.8-4.8Z" />
          <circle cx="5.4" cy="7.2" r="0.7" fill="currentColor" stroke="none" />
          <circle cx="7.4" cy="5.2" r="0.7" fill="currentColor" stroke="none" />
          <circle cx="10.2" cy="5.6" r="0.7" fill="currentColor" stroke="none" />
        </svg>
      );
    case "shortcuts":
      return (
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M6.2 6.2V4.4a1.6 1.6 0 1 0-1.6 1.6h6.8a1.6 1.6 0 1 0-1.6-1.6v7.2a1.6 1.6 0 1 0 1.6-1.6H4.6a1.6 1.6 0 1 0 1.6 1.6V6.2Z" />
        </svg>
      );
    case "context":
      return (
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <rect x="2.2" y="2.8" width="11.6" height="10.4" rx="2.2" />
          <path d="M2.2 6h11.6" />
          <path d="M5.2 9.4h5.6" />
        </svg>
      );
    case "notifications":
      return (
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M8 2.4a3.6 3.6 0 0 1 3.6 3.6v2.6l1.1 1.7H3.3l1.1-1.7V6A3.6 3.6 0 0 1 8 2.4Z" />
          <path d="M6.6 12.2a1.4 1.4 0 0 0 2.8 0" />
        </svg>
      );
    case "dynamic-island":
      return (
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <rect x="2" y="4.2" width="12" height="7.6" rx="3.8" />
          <circle cx="5.4" cy="8" r="1.2" fill="currentColor" stroke="none" />
          <path d="M8.5 8h2.6" />
        </svg>
      );
    case "desktop-pet":
      return (
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M8 2.4c3.4 0 5.6 2.1 5.6 5.6S11.4 13.6 8 13.6 2.4 11.5 2.4 8 4.6 2.4 8 2.4Z" />
          <circle cx="6.2" cy="7.5" r="0.8" fill="currentColor" stroke="none" />
          <circle cx="9.8" cy="7.5" r="0.8" fill="currentColor" stroke="none" />
          <path d="M6.3 10.1c.5.5 1.1.8 1.7.8s1.2-.3 1.7-.8" />
        </svg>
      );
    case "permissions":
      return (
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <rect x="3" y="6.8" width="10" height="7" rx="1.6" />
          <path d="M5 6.8V5a3 3 0 0 1 6 0v1.8M8 9.7v1.4" />
        </svg>
      );
    case "usage":
      return (
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M3 13V8.5M8 13V3.5M13 13V6.5" />
        </svg>
      );
    case "backup":
      return (
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <rect x="2.5" y="3" width="11" height="3.2" rx="1" />
          <path d="M3.5 6.2v6.1a1.2 1.2 0 0 0 1.2 1.2h6.6a1.2 1.2 0 0 0 1.2-1.2V6.2" />
          <path d="M6.6 9.4h2.8" />
        </svg>
      );
    case "security":
      return (
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M8 2.2 12.8 4v3.8c0 2.9-2 5.1-4.8 5.9-2.8-.8-4.8-3-4.8-5.9V4L8 2.2Z" />
          <path d="M6.2 8.2 7.5 9.5l2.5-2.7" />
        </svg>
      );
  }
}
