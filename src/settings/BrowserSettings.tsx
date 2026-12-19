import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { Button } from "../../packages/ui/index.js";
import type { BrowserWorkspaceSnapshot } from "../../packages/agent/protocol.ts";
import {
  addQuickSiteItem,
  BROWSER_SEARCH_ENGINES,
  clearAllBookmarks,
  clearBrowserHistory,
  displayBrowserHost,
  getBrowserLibrarySnapshot,
  hashBrowserColorIndex,
  MAX_QUICK_SITES,
  normalizeBrowserSearchEngine,
  removeQuickSiteItem,
  resetQuickSitesToDefault,
  setBrowserSearchEngine,
  setIsolateTabsByConversation,
  setShowBookmarksBar,
  subscribeBrowserLibrary,
  type BrowserLibraryState,
  type BrowserSearchEngine,
  type BrowserSearchEngineOption,
} from "../shared/browser-library";
import { useI18n } from "../shared/i18n";
import { requestBrowserFavicons } from "../shared/browser-favicons";
import { useImeCompositionGuard } from "../shared/useImeGuard";
import { BrowserChromeImportModal } from "../panels/BrowserChromeImportModal";
import { BrowserFavicon } from "../panels/BrowserFavicon";
import "../panels/embedded-browser.css";
import {
  SettingsGroup,
  SettingsHeading,
  SettingsInput,
  SettingsRow,
  SettingsSelect,
  SettingsSwitch,
} from "./controls";
import { BrowserLinkSettings } from "./BrowserLinkSettings";
import "./browser-settings.css";

export function BrowserSettings() {
  const { tr } = useI18n();
  const canImportBrowser = navigator.platform.startsWith("Mac");
  const ime = useImeCompositionGuard();
  const [library, setLibrary] = useState<BrowserLibraryState>(() => getBrowserLibrarySnapshot());
  const [snapshot, setSnapshot] = useState<BrowserWorkspaceSnapshot | null>(null);
  const [importModalOpen, setImportModalOpen] = useState(false);
  const [closingTabs, setClosingTabs] = useState(false);
  const [confirmClearBookmarks, setConfirmClearBookmarks] = useState(false);
  const [addingQuickSite, setAddingQuickSite] = useState(false);
  const [quickUrl, setQuickUrl] = useState("");
  const [quickLabel, setQuickLabel] = useState("");
  const [quickError, setQuickError] = useState("");
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const noticeTimerRef = useRef<number | null>(null);

  const showNotice = useCallback((message: string, durationMs = 2000) => {
    if (noticeTimerRef.current !== null) {
      window.clearTimeout(noticeTimerRef.current);
      noticeTimerRef.current = null;
    }
    setNotice(message);
    if (message) {
      noticeTimerRef.current = window.setTimeout(() => {
        noticeTimerRef.current = null;
        setNotice((curr) => (curr === message ? "" : curr));
      }, durationMs);
    }
  }, []);

  useEffect(() => subscribeBrowserLibrary(setLibrary), []);

  useEffect(() => {
    const urls = library.quickSites.map((s) => s.url);
    if (urls.length > 0) requestBrowserFavicons(urls);
  }, [library.quickSites]);

  useEffect(() => {
    let mounted = true;
    void invoke<BrowserWorkspaceSnapshot>("agent_workspace_rpc", {
      method: "browser_status",
      args: {},
    }).then((snap) => {
      if (mounted && snap && "tabs" in snap) setSnapshot(snap);
    }).catch(() => {});

    let unlisten: (() => void) | undefined;
    void listen<BrowserWorkspaceSnapshot>("browser-state", (event) => {
      if (mounted && event.payload && "tabs" in event.payload) {
        setSnapshot(event.payload);
      }
    }).then((dispose) => {
      if (mounted) unlisten = dispose;
      else dispose();
    }).catch(() => {});

    return () => {
      mounted = false;
      unlisten?.();
      if (noticeTimerRef.current !== null) {
        window.clearTimeout(noticeTimerRef.current);
      }
    };
  }, []);

  const searchEngine: BrowserSearchEngine = normalizeBrowserSearchEngine(library.prefs.searchEngine);
  const currentEngineMeta = BROWSER_SEARCH_ENGINES.find((item) => item.id === searchEngine) ?? BROWSER_SEARCH_ENGINES[0]!;
  const getSearchEngineLabel = (engine: BrowserSearchEngineOption) => {
    if (engine.id === "baidu") return tr("百度", "Baidu");
    return engine.label;
  };
  const getSearchEngineDescription = (engine: BrowserSearchEngineOption) => {
    switch (engine.id) {
      case "bing":
        return tr("微软必应搜索，国内与海外网络均可直连", "Microsoft Bing Search, accessible directly worldwide");
      case "google":
        return tr("Google 网页搜索", "Google Web Search");
      case "baidu":
        return tr("中文关键词与国内站点检索", "Search Chinese keywords and mainland China sites");
      case "duckduckgo":
        return tr("隐私优先搜索引擎", "Privacy-first search engine");
      default:
        return engine.description;
    }
  };
  const isolateByConversation = library.prefs.isolateTabsByConversation !== false;
  const openTabs = snapshot?.tabs ?? [];
  const openAgentTabCount = openTabs.filter((t) => t.owner.kind === "agent").length;

  const handleCloseAllTabs = async () => {
    if (closingTabs || openTabs.length === 0) return;
    setClosingTabs(true);
    setError("");
    try {
      const next = await invoke<BrowserWorkspaceSnapshot>("agent_workspace_rpc", {
        method: "browser_tabs_close_all",
        args: {},
      });
      if (next && "tabs" in next) setSnapshot(next);
      showNotice(tr("已关闭全部浏览器页签", "Closed all browser tabs"));
    } catch (failure) {
      setError(typeof failure === "string" ? failure : tr("关闭全部页签失败，请重试。", "Failed to close all tabs. Please try again."));
    } finally {
      setClosingTabs(false);
    }
  };

  const handleAddQuickSite = (e: FormEvent) => {
    e.preventDefault();
    if (ime.isComposing()) return;
    const res = addQuickSiteItem(quickUrl, quickLabel);
    if (!res.ok) {
      setQuickError(res.error ?? tr("请输入有效的网址", "Please enter a valid URL"));
      return;
    }
    setQuickUrl("");
    setQuickLabel("");
    setQuickError("");
    setAddingQuickSite(false);
    showNotice(tr("已添加到常用网站", "Added to quick sites"));
  };

  return (
    <section className="settings-page browser-settings-page" aria-labelledby="browser-settings-heading">
      <SettingsHeading
        id="browser-settings-heading"
        title={tr("内置浏览器", "Built-in Browser")}
        description={tr(
          "管理链接打开方式、浏览偏好、书签、常用网站和会话记录。",
          "Manage link preferences, browsing settings, bookmarks, quick sites, and session history.",
        )}
      />

      {error && (
        <p className="browser-settings-error" role="alert" style={{ marginBottom: 12 }}>
          {error}
        </p>
      )}

      <BrowserLinkSettings />

      <SettingsGroup
        title={tr("浏览与界面", "Browsing & Interface")}
        actions={notice ? <span className="settings-saved" role="status">{notice}</span> : undefined}
      >
        <SettingsRow
          label={tr("默认搜索引擎", "Default Search Engine")}
          htmlFor="settings-browser-search-engine"
          description={getSearchEngineDescription(currentEngineMeta)}
        >
          <SettingsSelect
            id="settings-browser-search-engine"
            value={searchEngine}
            selectedLabel={getSearchEngineLabel(currentEngineMeta)}
            aria-label={tr("默认搜索引擎", "Default search engine")}
            onChange={(event) => {
              const next = normalizeBrowserSearchEngine(event.target.value);
              setBrowserSearchEngine(next);
              const nextMeta = BROWSER_SEARCH_ENGINES.find((item) => item.id === next);
              const label = nextMeta ? getSearchEngineLabel(nextMeta) : next;
              showNotice(tr("默认搜索引擎已切换为 {label}", "Default search engine switched to {label}", { label }));
            }}
          >
            {BROWSER_SEARCH_ENGINES.map((engine) => (
              <option key={engine.id} value={engine.id}>
                {getSearchEngineLabel(engine)}
              </option>
            ))}
          </SettingsSelect>
        </SettingsRow>

        <SettingsRow
          label={tr("显示书签栏", "Show Bookmarks Bar")}
          htmlFor="settings-browser-bookmarks-bar"
          description={library.bookmarks.length > 0
            ? tr(
              "在内置浏览器的地址栏下方显示书签栏（当前共 {count} 个书签）。",
              library.bookmarks.length === 1
                ? "Show the nested bookmarks bar below the address bar in the built-in browser ({count} bookmark)."
                : "Show the nested bookmarks bar below the address bar in the built-in browser ({count} bookmarks).",
              { count: library.bookmarks.length },
            )
            : tr(
              "收藏网页后，将在地址栏下方展示书签栏。",
              "Bookmark a page to display the bookmarks bar below the address bar.",
            )}
        >
          <SettingsSwitch
            id="settings-browser-bookmarks-bar"
            checked={library.prefs.showBookmarksBar}
            aria-label={tr("显示书签栏", "Show bookmarks bar")}
            onChange={(event) => {
              const next = event.target.checked;
              setShowBookmarksBar(next);
              showNotice(next ? tr("已开启书签栏", "Bookmarks bar shown") : tr("已隐藏书签栏", "Bookmarks bar hidden"));
            }}
          />
        </SettingsRow>

        <SettingsRow
          label={tr("按对话隔离页签视图", "Isolate Tabs by Conversation")}
          htmlFor="settings-browser-isolate-tabs"
          tooltip={tr(
            "开启后，任务对话与伙伴对话侧边栏默认仅显示归属当前对话的页签；你仍可在页签栏一键切换查看全部页签。",
            "When enabled, Task and Partner sidebars show only tabs belonging to the current conversation by default. You can still toggle to view all tabs in the tab bar.",
          )}
          description={tr(
            "保持不同任务与伙伴的网页上下文清爽互不干扰。",
            "Keep web context separate and focused across different Tasks and Partners.",
          )}
        >
          <SettingsSwitch
            id="settings-browser-isolate-tabs"
            checked={isolateByConversation}
            aria-label={tr("按对话隔离页签视图", "Isolate tabs by conversation")}
            onChange={(event) => {
              const next = event.target.checked;
              setIsolateTabsByConversation(next);
              showNotice(
                next
                  ? tr("已开启按对话隔离页签", "Tab isolation by conversation enabled")
                  : tr("已设为默认显示全部页签", "Set to show all tabs by default"),
              );
            }}
          />
        </SettingsRow>
      </SettingsGroup>

      {canImportBrowser && <SettingsGroup title={tr("外部浏览器迁移", "Import from External Browsers")}>
        <SettingsRow
          label={tr("从 Chrome / Arc / Edge / Brave 导入", "Import from Chrome / Arc / Edge / Brave")}
          description={tr(
            "将本机浏览器的书签、常用网站、浏览历史与共享站点登录态（Cookies）迁入 Keyline 内置浏览器。当前库：{bookmarks} 书签 · {quickSites} 常用网站 · {history} 历史。",
            "Import bookmarks, quick sites, browsing history, and shared site cookies from your local browser into Keyline's built-in browser. Current library: {bookmarks} bookmarks · {quickSites} quick sites · {history} history items.",
            {
              bookmarks: library.bookmarks.length,
              quickSites: library.quickSites.length,
              history: library.history.length,
            },
          )}
        >
          <Button
            variant="capsule"
            size="small"
            onClick={() => setImportModalOpen(true)}
          >
            {tr("从 Chrome 导入…", "Import from Chrome…")}
          </Button>
        </SettingsRow>
      </SettingsGroup>}

      <SettingsGroup
        title={tr("起始页常用网站", "Start Page Quick Sites")}
        actions={(
          <div className="settings-inline-controls">
            {library.quickSitesCustomized && (
              <Button
                variant="text"
                size="small"
                onClick={() => {
                  resetQuickSitesToDefault();
                  setAddingQuickSite(false);
                  setQuickError("");
                  showNotice(tr("已恢复默认常用网站", "Restored default quick sites"));
                }}
              >
                {tr("恢复默认", "Restore Defaults")}
              </Button>
            )}
            {library.quickSites.length < MAX_QUICK_SITES && (
              <Button
                variant="capsule"
                size="small"
                onClick={() => {
                  setAddingQuickSite((v) => !v);
                  setQuickError("");
                }}
              >
                {addingQuickSite ? tr("收起", "Collapse") : tr("+ 添加网站", "+ Add Site")}
              </Button>
            )}
          </div>
        )}
      >
        <div className="browser-settings-quick-wrap">
          {library.quickSites.length === 0 ? (
            <p className="browser-settings-empty-note">
              {tr("暂无常用网站，可点击右上角添加或恢复默认。", "No quick sites yet. Click top right to add one or restore defaults.")}
            </p>
          ) : (
            <div className="browser-settings-quick-grid" role="list" aria-label={tr("起始页常用网站列表", "Start page quick sites list")}>
              {library.quickSites.map((site) => {
                const host = displayBrowserHost(site.url);
                return (
                  <div key={site.id} className="browser-settings-site-chip" role="listitem" title={`${site.label}\n${site.url}`}>
                    <BrowserFavicon
                      url={site.url}
                      size={14}
                      className="eb-bm-bar-favicon"
                      fallback={(
                        <span
                          className="eb-bm-bar-dot"
                          data-color={String(hashBrowserColorIndex(host || site.label))}
                          aria-hidden="true"
                        />
                      )}
                    />
                    <span className="browser-settings-site-label">{site.label}</span>
                    {host && host.toLowerCase() !== site.label.toLowerCase() && (
                      <span className="browser-settings-site-host">{host}</span>
                    )}
                    <button
                      type="button"
                      className="browser-settings-site-remove"
                      aria-label={tr("移除常用网站 {label}", "Remove quick site {label}", { label: site.label })}
                      onClick={() => {
                        removeQuickSiteItem(site.id);
                        showNotice(tr("已移除 {label}", "Removed {label}", { label: site.label }));
                      }}
                    >
                      ×
                    </button>
                  </div>
                );
              })}
            </div>
          )}

          {addingQuickSite && (
            <form className="browser-settings-add-form" onSubmit={handleAddQuickSite}>
              <SettingsInput
                className="browser-settings-add-url"
                value={quickUrl}
                placeholder={tr("网址，如 linear.app 或 https://...", "URL, e.g. linear.app or https://...")}
                aria-label={tr("常用网站网址", "Quick site URL")}
                onCompositionStart={ime.onCompositionStart}
                onCompositionEnd={ime.onCompositionEnd}
                onBlur={ime.onBlur}
                onKeyDown={(e) => {
                  if (ime.shouldIgnoreKeyDown(e)) return;
                }}
                onChange={(e) => {
                  setQuickUrl(e.target.value);
                  if (quickError) setQuickError("");
                }}
              />
              <SettingsInput
                className="browser-settings-add-label"
                value={quickLabel}
                placeholder={tr("名称（可选）", "Name (optional)")}
                aria-label={tr("常用网站名称", "Quick site name")}
                onCompositionStart={ime.onCompositionStart}
                onCompositionEnd={ime.onCompositionEnd}
                onBlur={ime.onBlur}
                onKeyDown={(e) => {
                  if (ime.shouldIgnoreKeyDown(e)) return;
                }}
                onChange={(e) => setQuickLabel(e.target.value)}
              />
              <Button variant="filled" size="small" type="submit" disabled={!quickUrl.trim()}>
                {tr("保存", "Save")}
              </Button>
            </form>
          )}
          {quickError && <p className="browser-settings-error">{quickError}</p>}
        </div>
      </SettingsGroup>

      <SettingsGroup title={tr("数据与页签管理", "Data & Tab Management")}>
        <SettingsRow
          label={tr("已打开的共享页签", "Open Shared Tabs")}
          description={openTabs.length > 0
            ? openAgentTabCount > 0
              ? tr(
                "当前共 {total} 个打开中的页签（含 {agentCount} 个伙伴页签）。",
                openTabs.length === 1
                  ? "{total} open tab (including {agentCount} Partner tab)."
                  : openAgentTabCount === 1
                    ? "{total} open tabs (including {agentCount} Partner tab)."
                    : "{total} open tabs (including {agentCount} Partner tabs).",
                { total: openTabs.length, agentCount: openAgentTabCount },
              )
              : tr(
                "当前共 {total} 个打开中的页签。",
                openTabs.length === 1 ? "{total} open tab." : "{total} open tabs.",
                { total: openTabs.length },
              )
            : tr("当前没有已打开的浏览器页签。", "No open browser tabs.")}
        >
          <Button
            variant="capsule"
            size="small"
            data-destructive=""
            disabled={closingTabs || openTabs.length === 0}
            onClick={() => { void handleCloseAllTabs(); }}
          >
            {closingTabs ? tr("关闭中…", "Closing…") : tr("关闭全部页签", "Close All Tabs")}
          </Button>
        </SettingsRow>

        <SettingsRow
          label={tr("书签库", "Bookmarks")}
          description={library.bookmarks.length > 0
            ? tr(
              "当前共保存 {count} 个书签。",
              library.bookmarks.length === 1 ? "{count} saved bookmark." : "{count} saved bookmarks.",
              { count: library.bookmarks.length },
            )
            : tr("暂无已保存的书签。", "No saved bookmarks.")}
        >
          {confirmClearBookmarks ? (
            <div className="settings-inline-controls">
              <Button
                variant="text"
                size="small"
                onClick={() => setConfirmClearBookmarks(false)}
              >
                {tr("取消", "Cancel")}
              </Button>
              <Button
                variant="capsule"
                size="small"
                data-destructive=""
                onClick={() => {
                  clearAllBookmarks();
                  setConfirmClearBookmarks(false);
                  showNotice(tr("已清空全部书签", "Cleared all bookmarks"));
                }}
              >
                {tr("确认清空", "Confirm Clear")}
              </Button>
            </div>
          ) : (
            <Button
              variant="capsule"
              size="small"
              data-destructive=""
              disabled={library.bookmarks.length === 0}
              onClick={() => setConfirmClearBookmarks(true)}
            >
              {tr("清空书签", "Clear Bookmarks")}
            </Button>
          )}
        </SettingsRow>

        <SettingsRow
          label={tr("浏览历史", "Browsing History")}
          description={library.history.length > 0
            ? tr(
              "当前共记录 {count} 条历史访问。",
              library.history.length === 1 ? "{count} history entry recorded." : "{count} history entries recorded.",
              { count: library.history.length },
            )
            : tr("暂无浏览历史记录。", "No browsing history.")}
        >
          <Button
            variant="capsule"
            size="small"
            data-destructive=""
            disabled={library.history.length === 0}
            onClick={() => {
              clearBrowserHistory();
              showNotice(tr("已清空浏览历史", "Cleared browsing history"));
            }}
          >
            {tr("清空历史", "Clear History")}
          </Button>
        </SettingsRow>
      </SettingsGroup>

      <BrowserChromeImportModal
        open={importModalOpen}
        onClose={() => setImportModalOpen(false)}
        onImported={(summary, raw) => {
          const urls = [
            ...raw.bookmarks.map((b) => b.url),
            ...raw.topSites.map((s) => s.url),
            ...raw.history.slice(0, 80).map((h) => h.url),
          ];
          if (urls.length > 0) {
            requestBrowserFavicons(urls, { forceRefresh: true });
          }
          showNotice(
            tr(
              "已导入 {bookmarks} 个书签与 {history} 条历史",
              "Imported {bookmarks} bookmarks and {history} history items",
              { bookmarks: summary.bookmarksAdded, history: summary.historyAdded },
            ),
            2600,
          );
        }}
      />
    </section>
  );
}
