import { useEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { useI18n } from "../shared/i18n";
import { useImeCompositionGuard } from "../shared/useImeGuard";
import {
  SidebarExtensionGlyph,
  type ConversationSidebarExtension,
  type SidebarExtensionIconKind,
  type SidebarLauncherRecommendation,
} from "./ConversationSidebar";
import { detectLauncherUrlInput } from "./conversation-sidebar-tabs";

export interface SidebarBlankTabLauncherProps {
  extensions: readonly ConversationSidebarExtension[];
  recommendations?: readonly SidebarLauncherRecommendation[];
  activeTabIds?: ReadonlySet<string>;
  autoFocusNonce?: number;
  onSelectExtension: (extensionId: string) => void;
  onOpenUrl?: (url: string) => void;
}

function LauncherRecommendationIcon({ kind }: { kind: SidebarLauncherRecommendation["icon"] }) {
  switch (kind) {
    case "doc":
      return (
        <svg aria-hidden="true" width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
          <path d="M4 2.2h5.2L12.8 5.8v8a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V3.2a1 1 0 0 1 1-1Z" />
          <path d="M9.2 2.2v3.6h3.6M5.3 8.5h5.4M5.3 11h3.6" />
        </svg>
      );
    case "file":
      return (
        <svg aria-hidden="true" width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
          <path d="M4 2.2h5.2L12.8 5.8v8a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V3.2a1 1 0 0 1 1-1Z" />
          <path d="M9.2 2.2v3.6h3.6" />
        </svg>
      );
    case "globe":
      return <SidebarExtensionGlyph kind="browser" size={15} />;
    default:
      return <SidebarExtensionGlyph kind={kind as SidebarExtensionIconKind} size={15} />;
  }
}

export function inferExtensionIcon(ext: Pick<ConversationSidebarExtension, "id" | "icon">): SidebarExtensionIconKind {
  if (ext.icon) return ext.icon;
  if (ext.id === "overview") return "overview";
  if (ext.id === "files") return "files";
  if (ext.id === "wiki") return "wiki";
  if (ext.id === "tasks") return "tasks";
  if (ext.id === "partners") return "partners";
  if (ext.id === "memory") return "memory";
  if (ext.id === "browser") return "browser";
  if (ext.id === "tools") return "tools";
  if (ext.id.startsWith("plugin:") && ext.id.includes("terminal")) return "terminal";
  if (ext.id.startsWith("plugin:")) return "plugin";
  if (ext.id.startsWith("resource:")) return "resource";
  return "plugin";
}

export function SidebarBlankTabLauncher({
  extensions,
  recommendations = [],
  activeTabIds,
  autoFocusNonce = 0,
  onSelectExtension,
  onOpenUrl,
}: SidebarBlankTabLauncherProps) {
  const { tr } = useI18n();
  const ime = useImeCompositionGuard();
  const [query, setQuery] = useState("");
  const [showAllPlugins, setShowAllPlugins] = useState(false);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!autoFocusNonce) return;
    const raf = requestAnimationFrame(() => {
      inputRef.current?.focus();
      inputRef.current?.select();
    });
    return () => cancelAnimationFrame(raf);
  }, [autoFocusNonce]);

  const trimmedQuery = query.trim();
  const normalizedQuery = trimmedQuery.toLowerCase();
  const detectedUrl = useMemo(
    () => (onOpenUrl ? detectLauncherUrlInput(trimmedQuery) : null),
    [onOpenUrl, trimmedQuery],
  );

  const primaryExtensions = useMemo(
    () => extensions.filter((ext) => ext.launcherGroup !== "plugin"),
    [extensions],
  );
  const pluginExtensions = useMemo(
    () => extensions.filter((ext) => ext.launcherGroup === "plugin"),
    [extensions],
  );

  const filteredPrimary = useMemo(() => {
    if (!normalizedQuery) return primaryExtensions;
    return primaryExtensions.filter((ext) => (
      ext.label.toLowerCase().includes(normalizedQuery)
      || ext.id.toLowerCase().includes(normalizedQuery)
    ));
  }, [primaryExtensions, normalizedQuery]);

  const filteredPlugins = useMemo(() => {
    if (!normalizedQuery) return pluginExtensions;
    return pluginExtensions.filter((ext) => (
      ext.label.toLowerCase().includes(normalizedQuery)
      || ext.id.toLowerCase().includes(normalizedQuery)
    ));
  }, [pluginExtensions, normalizedQuery]);

  const filteredRecommendations = useMemo(() => {
    if (!normalizedQuery) return recommendations.slice(0, 6);
    return recommendations
      .filter((item) => {
        const hay = `${item.title} ${item.subtitle} ${item.keywords ?? ""}`.toLowerCase();
        return hay.includes(normalizedQuery);
      })
      .slice(0, 8);
  }, [recommendations, normalizedQuery]);

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (ime.isComposing()) return;
    if (detectedUrl && onOpenUrl) {
      setQuery("");
      onOpenUrl(detectedUrl);
      return;
    }
    if (filteredPrimary.length > 0) {
      onSelectExtension(filteredPrimary[0]!.id);
      return;
    }
    if (filteredPlugins.length > 0) {
      onSelectExtension(filteredPlugins[0]!.id);
      return;
    }
    if (filteredRecommendations.length > 0) {
      filteredRecommendations[0]!.onSelect();
    }
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (ime.shouldIgnoreKeyDown(e)) return;
    if (e.key === "Escape" && query) {
      e.preventDefault();
      e.stopPropagation();
      setQuery("");
    }
  };

  const hasMatches = Boolean(
    detectedUrl
    || filteredPrimary.length > 0
    || filteredPlugins.length > 0
    || filteredRecommendations.length > 0,
  );

  return (
    <div className="pp-ws-launcher">
      <div className="pp-ws-launcher-inner">
        <form className="pp-ws-launcher-search" onSubmit={handleSubmit}>
          <span className="pp-ws-launcher-search-icon" aria-hidden="true">
            {detectedUrl ? (
              <SidebarExtensionGlyph kind="browser" size={15} />
            ) : (
              <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                <circle cx="7.2" cy="7.2" r="4.6" />
                <path d="m10.8 10.8 2.8 2.8" />
              </svg>
            )}
          </span>
          <input
            ref={inputRef}
            type="text"
            className="pp-ws-launcher-input"
            value={query}
            placeholder={
              onOpenUrl
                ? tr("搜索面板、工具或输入 URL", "Search panels, tools, or enter a URL")
                : tr("搜索面板或工具", "Search panels or tools")
            }
            aria-label={tr("搜索侧边栏面板或输入网址", "Search sidebar panels or enter URL")}
            onChange={(e) => setQuery(e.target.value)}
            onCompositionStart={ime.onCompositionStart}
            onCompositionEnd={ime.onCompositionEnd}
            onBlur={ime.onBlur}
            onKeyDown={handleKeyDown}
          />
          {detectedUrl ? (
            <button type="submit" className="pp-ws-launcher-go">
              {tr("访问", "Open")}
            </button>
          ) : query ? (
            <button
              type="button"
              className="pp-ws-launcher-clear"
              aria-label={tr("清空搜索", "Clear search")}
              onClick={() => setQuery("")}
            >
              ×
            </button>
          ) : null}
        </form>

        {detectedUrl && (
          <section className="pp-ws-launcher-section" aria-label={tr("打开网页", "Open URL")}>
            <button
              type="button"
              className="pp-ws-launcher-rec-row"
              onClick={() => {
                setQuery("");
                onOpenUrl?.(detectedUrl);
              }}
            >
              <span className="pp-ws-launcher-rec-icon">
                <SidebarExtensionGlyph kind="browser" size={15} />
              </span>
              <span className="pp-ws-launcher-rec-copy">
                <span className="pp-ws-launcher-rec-title">{detectedUrl}</span>
                <span className="pp-ws-launcher-rec-sub">{tr("在浏览器标签页打开", "Open in Browser tab")}</span>
              </span>
            </button>
          </section>
        )}

        {(filteredPrimary.length > 0 || (pluginExtensions.length > 0 && !normalizedQuery)) && (
          <section className="pp-ws-launcher-section" aria-label={tr("打开", "Open")}>
            <div className="pp-ws-launcher-section-head">
              <span className="pp-ws-launcher-section-title">{tr("打开", "Open")}</span>
              {pluginExtensions.length > 0 && !normalizedQuery && (
                <button
                  type="button"
                  className="pp-ws-launcher-more-btn"
                  aria-expanded={showAllPlugins}
                  title={showAllPlugins ? tr("收起更多插件", "Hide extra plugins") : tr("展开更多插件", "Show more plugins")}
                  onClick={() => setShowAllPlugins((prev) => !prev)}
                >
                  <svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
                    <circle cx="3.5" cy="8" r="1.2" />
                    <circle cx="8" cy="8" r="1.2" />
                    <circle cx="12.5" cy="8" r="1.2" />
                  </svg>
                </button>
              )}
            </div>

            {filteredPrimary.length > 0 && (
              <div className="pp-ws-launcher-grid">
                {filteredPrimary.map((ext) => {
                  const iconKind = inferExtensionIcon(ext);
                  const alreadyOpen = Boolean(activeTabIds?.has(ext.id));
                  return (
                    <button
                      key={ext.id}
                      type="button"
                      className="pp-ws-launcher-tile"
                      data-open={alreadyOpen || undefined}
                      onClick={() => onSelectExtension(ext.id)}
                    >
                      <span className="pp-ws-launcher-tile-top">
                        <span className="pp-ws-launcher-tile-icon" aria-hidden="true">
                          <SidebarExtensionGlyph kind={iconKind} size={16} />
                        </span>
                        {ext.statusDot ? (
                          <span
                            className="pp-dot"
                            data-state={ext.statusDot.tone}
                            title={ext.statusDot.label}
                          />
                        ) : typeof ext.badge === "number" && ext.badge > 0 ? (
                          <span className="pp-ws-launcher-tile-badge">{ext.badge}</span>
                        ) : ext.shortcutHint ? (
                          <span className="pp-ws-launcher-tile-kbd">{ext.shortcutHint}</span>
                        ) : null}
                      </span>
                      <span className="pp-ws-launcher-tile-label">{ext.label}</span>
                    </button>
                  );
                })}
              </div>
            )}

            {pluginExtensions.length > 0 && !normalizedQuery && (
              <div className="pp-ws-launcher-plugins-toggle-wrap">
                <button
                  type="button"
                  className="pp-ws-launcher-plugins-row"
                  aria-expanded={showAllPlugins}
                  onClick={() => setShowAllPlugins((prev) => !prev)}
                >
                  <span className="pp-ws-launcher-rec-icon">
                    <SidebarExtensionGlyph kind="plugin" size={15} />
                  </span>
                  <span className="pp-ws-launcher-plugins-label">
                    {tr("更多插件与扩展", "Plugins & Extensions")}
                  </span>
                  <span className="pp-ws-launcher-plugins-count">{pluginExtensions.length}</span>
                  <svg
                    className="pp-ws-launcher-plugins-chevron"
                    data-open={showAllPlugins || undefined}
                    width="13"
                    height="13"
                    viewBox="0 0 16 16"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.5"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    aria-hidden="true"
                  >
                    <path d="M6.2 3.7 10.5 8l-4.3 4.3" />
                  </svg>
                </button>
              </div>
            )}

            {pluginExtensions.length > 0 && (normalizedQuery ? filteredPlugins.length > 0 : showAllPlugins) && (
              <div className="pp-ws-launcher-plugin-list" aria-label={tr("插件面板", "Plugin panels")}>
                {(normalizedQuery ? filteredPlugins : pluginExtensions).map((ext) => (
                  <button
                    key={ext.id}
                    type="button"
                    className="pp-ws-launcher-rec-row"
                    onClick={() => onSelectExtension(ext.id)}
                  >
                    <span className="pp-ws-launcher-rec-icon">
                      <SidebarExtensionGlyph kind={inferExtensionIcon(ext)} size={15} />
                    </span>
                    <span className="pp-ws-launcher-rec-copy">
                      <span className="pp-ws-launcher-rec-title">{ext.label}</span>
                      <span className="pp-ws-launcher-rec-sub">
                        {ext.shortcutHint ? `${tr("插件", "Plugin")} · ${ext.shortcutHint}` : tr("插件", "Plugin")}
                      </span>
                    </span>
                  </button>
                ))}
              </div>
            )}
          </section>
        )}

        {filteredPlugins.length > 0 && filteredPrimary.length === 0 && normalizedQuery && (
          <section className="pp-ws-launcher-section" aria-label={tr("插件", "Plugins")}>
            <div className="pp-ws-launcher-section-head">
              <span className="pp-ws-launcher-section-title">{tr("插件", "Plugins")}</span>
            </div>
            <div className="pp-ws-launcher-rec-list">
              {filteredPlugins.map((ext) => (
                <button
                  key={ext.id}
                  type="button"
                  className="pp-ws-launcher-rec-row"
                  onClick={() => onSelectExtension(ext.id)}
                >
                  <span className="pp-ws-launcher-rec-icon">
                    <SidebarExtensionGlyph kind={inferExtensionIcon(ext)} size={15} />
                  </span>
                  <span className="pp-ws-launcher-rec-copy">
                    <span className="pp-ws-launcher-rec-title">{ext.label}</span>
                    <span className="pp-ws-launcher-rec-sub">{tr("插件", "Plugin")}</span>
                  </span>
                </button>
              ))}
            </div>
          </section>
        )}

        {filteredRecommendations.length > 0 && (
          <section className="pp-ws-launcher-section" aria-label={tr("推荐", "Recommended")}>
            <div className="pp-ws-launcher-section-head">
              <span className="pp-ws-launcher-section-title">{tr("推荐", "Recommended")}</span>
            </div>
            <div className="pp-ws-launcher-rec-list">
              {filteredRecommendations.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  className="pp-ws-launcher-rec-row"
                  data-tone={item.tone || undefined}
                  onClick={item.onSelect}
                >
                  <span className="pp-ws-launcher-rec-icon">
                    <LauncherRecommendationIcon kind={item.icon} />
                  </span>
                  <span className="pp-ws-launcher-rec-copy">
                    <span className="pp-ws-launcher-rec-title">{item.title}</span>
                    <span className="pp-ws-launcher-rec-sub">{item.subtitle}</span>
                  </span>
                </button>
              ))}
            </div>
          </section>
        )}

        {!hasMatches && (
          <div className="pp-ws-launcher-empty">
            {tr("没有找到匹配的面板、工具或文件", "No matching panels, tools, or files")}
          </div>
        )}
      </div>
    </div>
  );
}
