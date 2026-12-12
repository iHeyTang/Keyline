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
} from "../shared/browser-library";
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
import "./browser-settings.css";

export function BrowserSettings() {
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
      showNotice("已关闭全部浏览器页签");
    } catch (failure) {
      setError(typeof failure === "string" ? failure : "关闭全部页签失败，请重试。");
    } finally {
      setClosingTabs(false);
    }
  };

  const handleAddQuickSite = (e: FormEvent) => {
    e.preventDefault();
    if (ime.isComposing()) return;
    const res = addQuickSiteItem(quickUrl, quickLabel);
    if (!res.ok) {
      setQuickError(res.error ?? "请输入有效的网址");
      return;
    }
    setQuickUrl("");
    setQuickLabel("");
    setQuickError("");
    setAddingQuickSite(false);
    showNotice("已添加到常用网站");
  };

  return (
    <section className="settings-page browser-settings-page" aria-labelledby="browser-settings-heading">
      <SettingsHeading
        id="browser-settings-heading"
        title="浏览器"
        description="统一管理任务对话与伙伴对话侧边栏中共享内置浏览器的偏好、书签、常用网站、Chrome 数据导入与会话记录。"
      />

      {error && (
        <p className="browser-settings-error" role="alert" style={{ marginBottom: 12 }}>
          {error}
        </p>
      )}

      <SettingsGroup
        title="浏览与界面"
        actions={notice ? <span className="settings-saved" role="status">{notice}</span> : undefined}
      >
        <SettingsRow
          label="默认搜索引擎"
          htmlFor="settings-browser-search-engine"
          description={currentEngineMeta.description}
        >
          <SettingsSelect
            id="settings-browser-search-engine"
            value={searchEngine}
            selectedLabel={currentEngineMeta.label}
            aria-label="默认搜索引擎"
            onChange={(event) => {
              const next = normalizeBrowserSearchEngine(event.target.value);
              setBrowserSearchEngine(next);
              const label = BROWSER_SEARCH_ENGINES.find((item) => item.id === next)?.label ?? next;
              showNotice(`默认搜索引擎已切换为 ${label}`);
            }}
          >
            {BROWSER_SEARCH_ENGINES.map((engine) => (
              <option key={engine.id} value={engine.id}>
                {engine.label}
              </option>
            ))}
          </SettingsSelect>
        </SettingsRow>

        <SettingsRow
          label="显示书签栏"
          htmlFor="settings-browser-bookmarks-bar"
          description={library.bookmarks.length > 0
            ? `在侧边栏浏览器地址栏下方展示层级书签栏（当前共 ${library.bookmarks.length} 个书签）。`
            : "收藏网页或从 Chrome 导入书签后，将在地址栏下方展示书签栏。"}
        >
          <SettingsSwitch
            id="settings-browser-bookmarks-bar"
            checked={library.prefs.showBookmarksBar}
            aria-label="显示书签栏"
            onChange={(event) => {
              const next = event.target.checked;
              setShowBookmarksBar(next);
              showNotice(next ? "已开启书签栏" : "已隐藏书签栏");
            }}
          />
        </SettingsRow>

        <SettingsRow
          label="按对话隔离页签视图"
          htmlFor="settings-browser-isolate-tabs"
          tooltip="开启后，任务对话与伙伴对话侧边栏默认仅显示归属当前对话的页签；你仍可在页签栏一键切换查看全部页签。"
          description="保持不同任务与伙伴的网页上下文清爽互不干扰。"
        >
          <SettingsSwitch
            id="settings-browser-isolate-tabs"
            checked={isolateByConversation}
            aria-label="按对话隔离页签视图"
            onChange={(event) => {
              const next = event.target.checked;
              setIsolateTabsByConversation(next);
              showNotice(next ? "已开启按对话隔离页签" : "已设为默认显示全部页签");
            }}
          />
        </SettingsRow>
      </SettingsGroup>

      <SettingsGroup title="外部浏览器迁移">
        <SettingsRow
          label="从 Chrome / Arc / Edge / Brave 导入"
          description={`将本机浏览器的书签、常用网站、浏览历史与共享站点登录态（Cookies）迁入 Keyline 内置浏览器。当前库：${library.bookmarks.length} 书签 · ${library.quickSites.length} 常用网站 · ${library.history.length} 历史。`}
        >
          <Button
            variant="capsule"
            size="small"
            onClick={() => setImportModalOpen(true)}
          >
            从 Chrome 导入…
          </Button>
        </SettingsRow>
      </SettingsGroup>

      <SettingsGroup
        title="起始页常用网站"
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
                  showNotice("已恢复默认常用网站");
                }}
              >
                恢复默认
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
                {addingQuickSite ? "收起" : "+ 添加网站"}
              </Button>
            )}
          </div>
        )}
      >
        <div className="browser-settings-quick-wrap">
          {library.quickSites.length === 0 ? (
            <p className="browser-settings-empty-note">暂无常用网站，可点击右上角添加或恢复默认。</p>
          ) : (
            <div className="browser-settings-quick-grid" role="list" aria-label="起始页常用网站列表">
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
                      aria-label={`移除常用网站 ${site.label}`}
                      onClick={() => {
                        removeQuickSiteItem(site.id);
                        showNotice(`已移除 ${site.label}`);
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
                placeholder="网址，如 linear.app 或 https://..."
                aria-label="常用网站网址"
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
                placeholder="名称（可选）"
                aria-label="常用网站名称"
                onCompositionStart={ime.onCompositionStart}
                onCompositionEnd={ime.onCompositionEnd}
                onBlur={ime.onBlur}
                onKeyDown={(e) => {
                  if (ime.shouldIgnoreKeyDown(e)) return;
                }}
                onChange={(e) => setQuickLabel(e.target.value)}
              />
              <Button variant="filled" size="small" type="submit" disabled={!quickUrl.trim()}>
                保存
              </Button>
            </form>
          )}
          {quickError && <p className="browser-settings-error">{quickError}</p>}
        </div>
      </SettingsGroup>

      <SettingsGroup title="数据与页签管理">
        <SettingsRow
          label="已打开的共享页签"
          description={openTabs.length > 0
            ? `当前共 ${openTabs.length} 个打开中的页签${openAgentTabCount > 0 ? `（含 ${openAgentTabCount} 个伙伴页签）` : ""}。`
            : "当前没有已打开的浏览器页签。"}
        >
          <Button
            variant="capsule"
            size="small"
            data-destructive=""
            disabled={closingTabs || openTabs.length === 0}
            onClick={() => { void handleCloseAllTabs(); }}
          >
            {closingTabs ? "关闭中…" : "关闭全部页签"}
          </Button>
        </SettingsRow>

        <SettingsRow
          label="书签库"
          description={library.bookmarks.length > 0
            ? `当前共保存 ${library.bookmarks.length} 个书签。`
            : "暂无已保存的书签。"}
        >
          {confirmClearBookmarks ? (
            <div className="settings-inline-controls">
              <Button
                variant="text"
                size="small"
                onClick={() => setConfirmClearBookmarks(false)}
              >
                取消
              </Button>
              <Button
                variant="capsule"
                size="small"
                data-destructive=""
                onClick={() => {
                  clearAllBookmarks();
                  setConfirmClearBookmarks(false);
                  showNotice("已清空全部书签");
                }}
              >
                确认清空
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
              清空书签
            </Button>
          )}
        </SettingsRow>

        <SettingsRow
          label="浏览历史"
          description={library.history.length > 0
            ? `当前共记录 ${library.history.length} 条历史访问。`
            : "暂无浏览历史记录。"}
        >
          <Button
            variant="capsule"
            size="small"
            data-destructive=""
            disabled={library.history.length === 0}
            onClick={() => {
              clearBrowserHistory();
              showNotice("已清空浏览历史");
            }}
          >
            清空历史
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
          showNotice(`已导入 ${summary.bookmarksAdded} 个书签与 ${summary.historyAdded} 条历史`, 2600);
        }}
      />
    </section>
  );
}
