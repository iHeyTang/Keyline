import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
  type MouseEvent,
} from "react";
import type { BrowserTabSnapshot, BrowserTakeoverReason } from "../../packages/agent/protocol.ts";
import {
  addQuickSiteItem,
  displayBrowserHost,
  getBrowserLibrarySnapshot,
  hashBrowserColorIndex,
  isBlankBrowserUrl,
  MAX_QUICK_SITES,
  queryOmniboxSuggestions,
  removeQuickSiteItem,
  resetQuickSitesToDefault,
  subscribeBrowserLibrary,
  type BrowserLibraryState,
  type BrowserOmniboxSuggestion,
  type QuickSiteItem,
} from "../shared/browser-library";
import { useI18n, tr } from "../shared/i18n";
import { useImeCompositionGuard } from "../shared/useImeGuard";
import { BrowserFavicon, useBrowserFavicon } from "./BrowserFavicon";
import { PartnerAvatar } from "./PartnerAvatar";
import { DESKTOP_PET_DEFAULT_SIZE } from "./desktop-pet-bubble";
import {
  resolveDesktopPetMofli,
  type DesktopPetSettingsRecord,
  type PartnerCompanionScene,
} from "./mofli-partner";
import feishuLogoUrl from "./assets/connectors/feishu.svg";

export type { QuickSiteItem };

const DEFAULT_DESKTOP_PET_SETTINGS: DesktopPetSettingsRecord = {
  name: "Keyline",
  showOnStartup: true,
  size: DESKTOP_PET_DEFAULT_SIZE,
  mofli: undefined,
};
let cachedDesktopPetSettings: DesktopPetSettingsRecord = DEFAULT_DESKTOP_PET_SETTINGS;

function getTakeoverReasonText(reason: BrowserTakeoverReason, t: typeof tr): string {
  switch (reason) {
    case "login":
      return t("登录", "Sign In");
    case "captcha":
      return t("验证码", "Verification");
    case "payment":
      return t("支付确认", "Payment Confirmation");
    case "confirm_submit":
      return t("提交确认", "Confirm Submission");
    case "manual_step":
      return t("手动操作", "Manual Action");
  }
}

const LOCAL_HOST_PORT_RE = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:\/|$)/i;
const IPV4_HOST_RE = /^\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?(?:\/|$)/;
const DOMAIN_HOST_RE = /^[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)+(?::\d+)?(?:\/|$)/;

function detectAddressIntent(raw: string): "empty" | "url" | "search" {
  const trimmed = raw.trim();
  if (!trimmed) return "empty";
  if (LOCAL_HOST_PORT_RE.test(trimmed)) return "url";
  if (/^https?:\/\//i.test(trimmed)) return "url";
  if (!/\s/.test(trimmed) && (IPV4_HOST_RE.test(trimmed) || DOMAIN_HOST_RE.test(trimmed))) {
    return "url";
  }
  return "search";
}

function displayTabTitle(tab: BrowserTabSnapshot, t: typeof tr = tr): string {
  if (tab.title && tab.title.trim()) return tab.title.trim();
  if (isBlankBrowserUrl(tab.url)) return t("新标签页", "New Tab");
  return displayBrowserHost(tab.url) || tab.url;
}

function SiteBrandGlyph({ site }: { site: QuickSiteItem }) {
  switch (site.preset) {
    case "github":
      return (
        <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
          <path d="M12 2C6.477 2 2 6.484 2 12.017c0 4.425 2.865 8.18 6.839 9.504.5.092.682-.217.682-.483 0-.237-.008-.868-.013-1.703-2.782.605-3.369-1.343-3.369-1.343-.454-1.158-1.11-1.466-1.11-1.466-.908-.62.069-.608.069-.608 1.003.07 1.53 1.032 1.53 1.032.892 1.53 2.341 1.088 2.91.832.092-.647.35-1.088.636-1.338-2.22-.253-4.555-1.113-4.555-4.951 0-1.093.39-1.988 1.029-2.688-.103-.253-.446-1.272.098-2.65 0 0 .84-.27 2.75 1.026A9.564 9.564 0 0 1 12 6.844a9.59 9.59 0 0 1 2.504.337c1.909-1.296 2.747-1.027 2.747-1.027.546 1.379.202 2.398.1 2.651.64.7 1.028 1.595 1.028 2.688 0 3.848-2.339 4.695-4.566 4.943.359.309.678.92.678 1.855 0 1.338-.012 2.419-.012 2.747 0 .268.18.58.688.482A10.02 10.02 0 0 0 22 12.017C22 6.484 17.522 2 12 2Z" />
        </svg>
      );
    case "feishu":
      return (
        <img
          src={feishuLogoUrl}
          alt=""
          width={21}
          height={21}
          draggable={false}
          aria-hidden="true"
          style={{ display: "block" }}
        />
      );
    case "google":
      return (
        <svg width="19" height="19" viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path d="M21.805 12.23c0-.71-.064-1.392-.182-2.046H12v3.87h5.495a4.7 4.7 0 0 1-2.038 3.084v2.562h3.3c1.93-1.778 3.048-4.395 3.048-7.47Z" fill="#4285F4" />
          <path d="M12 22.2c2.76 0 5.075-.915 6.767-2.478l-3.3-2.562c-.915.614-2.085.976-3.467.976-2.667 0-4.925-1.8-5.73-4.222H2.86v2.644A10.22 10.22 0 0 0 12 22.2Z" fill="#34A853" />
          <path d="M6.27 13.914A6.135 6.135 0 0 1 5.95 12c0-.664.115-1.31.32-1.914V7.442H2.86A10.22 10.22 0 0 0 1.78 12c0 1.65.395 3.212 1.08 4.558l3.41-2.644Z" fill="#FBBC05" />
          <path d="M12 5.864c1.5 0 2.848.516 3.908 1.529l2.932-2.932C17.07 2.81 14.756 1.8 12 1.8A10.22 10.22 0 0 0 2.86 7.442l3.41 2.644C7.075 7.664 9.333 5.864 12 5.864Z" fill="#EA4335" />
        </svg>
      );
    case "bing":
      return (
        <svg width="19" height="19" viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path d="M6.2 3.2 10.4 4.7v11.6l5.4-3.1-2.4-1.1-1.5-3.7 7.9 2.8v4L10.4 20.8 6.2 18.4V3.2Z" fill="#008373" />
          <path d="M10.4 16.3 19.8 11.2v4L10.4 20.8v-4.5Z" fill="#00a896" />
        </svg>
      );
    case "notion":
      return (
        <svg width="19" height="19" viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <rect x="4" y="3.5" width="16" height="17" rx="3" stroke="currentColor" strokeWidth="1.75" />
          <path d="M8.7 16V8.4h1.6l3.9 5.3V8.4h1.4V16h-1.5l-4-5.4V16H8.7Z" fill="currentColor" />
        </svg>
      );
    default: {
      const initial = (site.label.trim() || displayBrowserHost(site.url) || "W").slice(0, 1).toUpperCase();
      return <span className="eb-site-monogram" aria-hidden="true">{initial}</span>;
    }
  }
}

function QuickSiteIconBadge({ site, colorIdx }: { site: QuickSiteItem; colorIdx: number }) {
  const favicon = useBrowserFavicon(site.preset ? undefined : site.url);
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const hasFavicon = Boolean(!site.preset && favicon && failedSrc !== favicon);

  return (
    <span
      className="eb-site-icon"
      data-brand={site.preset ?? "custom"}
      data-color={site.preset || hasFavicon ? undefined : String(colorIdx)}
      data-has-favicon={hasFavicon ? "true" : undefined}
    >
      {hasFavicon ? (
        <img
          src={favicon!}
          width={22}
          height={22}
          alt=""
          draggable={false}
          aria-hidden="true"
          className="eb-site-favicon"
          onError={() => setFailedSrc(favicon)}
        />
      ) : (
        <SiteBrandGlyph site={site} />
      )}
    </span>
  );
}

function StartSuggestLeadingIcon({ item }: { item: BrowserOmniboxSuggestion }) {
  const favicon = useBrowserFavicon(item.url);
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const hasFavicon = Boolean(favicon && failedSrc !== favicon);

  return (
    <span
      className="eb-suggest-kind-icon"
      data-kind={item.kind}
      data-has-favicon={hasFavicon ? "true" : undefined}
      aria-hidden="true"
    >
      {hasFavicon ? (
        <img
          src={favicon!}
          width={14}
          height={14}
          alt=""
          draggable={false}
          className="eb-suggest-favicon"
          onError={() => setFailedSrc(favicon)}
        />
      ) : item.kind === "bookmark" ? (
        <svg width="12" height="12" viewBox="0 0 16 16" fill="currentColor">
          <path d="M8 2.2 9.8 5.9l4.1.6-3 2.9.7 4.1L8 11.5l-3.6 2 .7-4.1-3-2.9 4.1-.6L8 2.2Z" />
        </svg>
      ) : item.kind === "tab" ? (
        <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5">
          <rect x="2.5" y="3" width="11" height="10" rx="2" />
          <path d="M2.5 6.5h11" />
        </svg>
      ) : (
        <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5">
          <circle cx="8" cy="8" r="5.5" />
          <path d="M8 5v3l2 1.2" />
        </svg>
      )}
    </span>
  );
}

export interface EmbeddedBrowserStartPageProps {
  compact: boolean;
  busy: boolean;
  allTabs: BrowserTabSnapshot[];
  awaitingTabs: BrowserTabSnapshot[];
  onNavigateUrl: (url: string, openInNewTab?: boolean) => void;
  onActivateTab: (tabId: string) => void;
  onOpenGroupsDrawer?: () => void;
  onOpenSettings?: () => void;
}

export function EmbeddedBrowserStartPage({
  compact,
  busy,
  allTabs,
  awaitingTabs,
  onNavigateUrl,
  onActivateTab,
  onOpenGroupsDrawer,
  onOpenSettings,
}: EmbeddedBrowserStartPageProps) {
  const { tr: t } = useI18n();
  const ime = useImeCompositionGuard();
  const pageRef = useRef<HTMLDivElement | null>(null);
  const [petSettings, setPetSettings] = useState<DesktopPetSettingsRecord>(
    () => cachedDesktopPetSettings,
  );
  const [library, setLibrary] = useState<BrowserLibraryState>(() => getBrowserLibrarySnapshot());
  const [draft, setDraft] = useState("");
  const [searchFocused, setSearchFocused] = useState(false);
  const [selectedSuggestionIdx, setSelectedSuggestionIdx] = useState(-1);
  const [addingOpen, setAddingOpen] = useState(false);
  const [addUrl, setAddUrl] = useState("");
  const [addLabel, setAddLabel] = useState("");
  const [addError, setAddError] = useState("");
  const addUrlRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => subscribeBrowserLibrary(setLibrary), []);

  useEffect(() => {
    let mounted = true;
    void invoke<DesktopPetSettingsRecord>("desktop_pet_settings")
      .then((loaded) => {
        if (!mounted || !loaded) return;
        cachedDesktopPetSettings = loaded;
        setPetSettings(loaded);
      })
      .catch(() => {});

    let unlisten: (() => void) | undefined;
    void listen<DesktopPetSettingsRecord>("desktop-pet-config", (event) => {
      if (!mounted || !event.payload) return;
      cachedDesktopPetSettings = event.payload;
      setPetSettings(event.payload);
    })
      .then((dispose) => {
        if (mounted) unlisten = dispose;
        else dispose();
      })
      .catch(() => {});

    return () => {
      mounted = false;
      unlisten?.();
    };
  }, []);

  useEffect(() => {
    if (addingOpen) {
      const id = requestAnimationFrame(() => addUrlRef.current?.focus());
      return () => cancelAnimationFrame(id);
    }
  }, [addingOpen]);

  const petMofli = useMemo(
    () => resolveDesktopPetMofli(petSettings.mofli),
    [petSettings.mofli],
  );
  const petName = petSettings.name?.trim() || "Keyline";
  const petIdentity = useMemo(() => ({ name: petName }), [petName]);

  const intent = useMemo(() => detectAddressIntent(draft), [draft]);
  const openNonBlankTabs = useMemo(
    () => allTabs.filter((t) => !isBlankBrowserUrl(t.url)),
    [allTabs],
  );
  const activeAgentTabs = useMemo(
    () => openNonBlankTabs.filter((t) => t.owner.kind === "agent" && t.controlState === "agent"),
    [openNonBlankTabs],
  );
  const petScene: PartnerCompanionScene = awaitingTabs.length > 0
    ? "waiting"
    : activeAgentTabs.length > 0
      ? "tooling"
      : "idle";

  const suggestions = useMemo<BrowserOmniboxSuggestion[]>(() => {
    if (!searchFocused || !draft.trim()) return [];
    return queryOmniboxSuggestions(draft, {
      tabs: openNonBlankTabs.map((tab) => ({
        tabId: tab.tabId,
        url: tab.url,
        title: displayTabTitle(tab, t),
        ownerLabel: tab.owner.kind === "agent" ? (tab.owner.agentName || t("伙伴", "Partner")) : t("我的页签", "My Tabs"),
      })),
      bookmarks: library.bookmarks,
      quickSites: library.quickSites,
      history: library.history,
      limit: 6,
    });
  }, [searchFocused, draft, openNonBlankTabs, library.bookmarks, library.quickSites, library.history, t]);

  useEffect(() => {
    setSelectedSuggestionIdx(-1);
  }, [draft, suggestions.length]);

  const selectSuggestion = (item: BrowserOmniboxSuggestion, openInNewTab = false) => {
    setDraft("");
    setSearchFocused(false);
    setSelectedSuggestionIdx(-1);
    if (item.kind === "tab" && item.tabId && !openInNewTab) {
      onActivateTab(item.tabId);
      return;
    }
    onNavigateUrl(item.url, openInNewTab);
  };

  const handleSearchSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (ime.isComposing()) return;
    if (selectedSuggestionIdx >= 0 && selectedSuggestionIdx < suggestions.length) {
      selectSuggestion(suggestions[selectedSuggestionIdx]!, false);
      return;
    }
    const trimmed = draft.trim();
    if (!trimmed) return;
    setDraft("");
    setSearchFocused(false);
    onNavigateUrl(trimmed, false);
  };

  const handleSearchKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (ime.shouldIgnoreKeyDown(e)) {
      return;
    }
    if (suggestions.length > 0) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setSelectedSuggestionIdx((prev) => (prev + 1) % suggestions.length);
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setSelectedSuggestionIdx((prev) => (prev <= 0 ? suggestions.length - 1 : prev - 1));
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        setSearchFocused(false);
        setSelectedSuggestionIdx(-1);
      }
    }
  };

  const handleSiteClick = (e: MouseEvent, url: string) => {
    const newTab = e.metaKey || e.ctrlKey;
    onNavigateUrl(url, newTab);
  };

  const handleRemoveSite = (id: string) => {
    removeQuickSiteItem(id);
  };

  const handleResetSites = () => {
    resetQuickSitesToDefault();
    setAddingOpen(false);
    setAddError("");
  };

  const handleAddSiteSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (ime.isComposing()) return;
    const res = addQuickSiteItem(addUrl, addLabel);
    if (!res.ok) {
      setAddError(res.error ?? t("请输入有效的网址", "Please enter a valid URL"));
      return;
    }
    setAddUrl("");
    setAddLabel("");
    setAddError("");
    setAddingOpen(false);
  };

  const visibleOpenTabs = openNonBlankTabs.slice(0, compact ? 4 : 6);

  return (
    <div ref={pageRef} className="eb-start-page" data-mode={compact ? "split" : "main"}>
      <div className="eb-start-atmosphere" aria-hidden="true" />
      <div className="eb-start-grid-bg" aria-hidden="true" />

      <div className="eb-start-inner">
        {/* Hero Identity */}
        <header className="eb-start-hero">
          <div className="eb-start-pet-stage">
            <PartnerAvatar
              className="eb-start-pet"
              agent={petIdentity}
              mofliConfig={petMofli}
              size="dot"
              interactive
              scene={petScene}
              gazeContainerRef={pageRef}
              title={petName}
            />
          </div>
          <h2 className="eb-start-title">{t("Keyline 浏览器", "Keyline Browser")}</h2>
          <p className="eb-start-sub">{t("共享登录态，按任务隔离你与伙伴的浏览页签", "Share sign-in sessions, with your and Partners' tabs isolated by Task")}</p>

          {(activeAgentTabs.length > 0 || awaitingTabs.length > 0) && (
            <div className="eb-start-live-pills">
              {awaitingTabs.length > 0 && (
                <button
                  type="button"
                  className="eb-start-live-pill"
                  data-tone="warn"
                  onClick={() => onActivateTab(awaitingTabs[0].tabId)}
                >
                  <span className="eb-start-live-dot" />
                  <span>{t("{count} 个页签等待接管", awaitingTabs.length === 1 ? "{count} tab awaiting takeover" : "{count} tabs awaiting takeover", { count: awaitingTabs.length })}</span>
                </button>
              )}
              {activeAgentTabs.length > 0 && (
                <button
                  type="button"
                  className="eb-start-live-pill"
                  data-tone="agent"
                  onClick={() => onActivateTab(activeAgentTabs[0].tabId)}
                >
                  <span className="eb-start-live-dot" />
                  <span>{t("{count} 个伙伴页签运行中", activeAgentTabs.length === 1 ? "{count} Partner tab running" : "{count} Partner tabs running", { count: activeAgentTabs.length })}</span>
                </button>
              )}
            </div>
          )}
        </header>

        {/* Elevated Spotlight-style Omnibox + Autocomplete Dropdown */}
        <div className="eb-start-search-wrap">
          <form className="eb-start-form" data-intent={intent} onSubmit={handleSearchSubmit}>
            <span className="eb-start-form-icon" aria-hidden="true">
              {intent === "url" ? (
                <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round">
                  <circle cx="8" cy="8" r="5.75" />
                  <path d="M2.4 8h11.2M8 2.25c1.55 1.55 2.4 3.55 2.4 5.75s-.85 4.2-2.4 5.75C6.45 12.2 5.6 10.2 5.6 8s.85-4.2 2.4-5.75Z" />
                </svg>
              ) : (
                <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                  <circle cx="7.25" cy="7.25" r="4.75" />
                  <path d="m10.9 10.9 2.75 2.75" />
                </svg>
              )}
            </span>
            <input
              type="text"
              className="eb-start-input"
              value={draft}
              placeholder={t("输入网址（如 github.com）、书签或历史关键词…", "Enter URL (e.g. github.com), bookmark, or history keyword…")}
              onFocus={() => setSearchFocused(true)}
              onCompositionStart={ime.onCompositionStart}
              onCompositionEnd={ime.onCompositionEnd}
              onBlur={() => {
                ime.onBlur();
                setSearchFocused(false);
              }}
              onKeyDown={handleSearchKeyDown}
              onChange={(e) => setDraft(e.target.value)}
            />
            {intent === "empty" ? (
              <span className="eb-start-form-hint" aria-hidden="true">
                <kbd className="eb-start-kbd">↵</kbd>
              </span>
            ) : (
              <button type="submit" className="eb-start-go" disabled={busy}>
                <span>{intent === "url" ? t("访问", "Go") : t("搜索", "Search")}</span>
                <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M2.5 6h7M6.5 3l3 3-3 3" />
                </svg>
              </button>
            )}
          </form>

          {suggestions.length > 0 && (
            <div className="eb-start-suggest-list" role="listbox" aria-label={t("匹配建议", "Suggestions")}>
              {suggestions.map((item, idx) => (
                <button
                  key={item.id}
                  type="button"
                  role="option"
                  aria-selected={idx === selectedSuggestionIdx}
                  className="eb-suggest-row"
                  data-selected={idx === selectedSuggestionIdx ? "true" : undefined}
                  onMouseEnter={() => setSelectedSuggestionIdx(idx)}
                  onMouseDown={(e) => {
                    e.preventDefault();
                    selectSuggestion(item, e.metaKey || e.ctrlKey);
                  }}
                >
                  <StartSuggestLeadingIcon item={item} />
                  <span className="eb-suggest-copy">
                    <span className="eb-suggest-title">{item.title}</span>
                    <span className="eb-suggest-url">{item.host || item.url}</span>
                  </span>
                  <span className="eb-suggest-badge">{item.subtitle}</span>
                </button>
              ))}
            </div>
          )}
        </div>

        {/* Safari-Style Favorites Tile Grid */}
        <section className="eb-start-section" aria-label={t("常用网站", "Favorites")}>
          <div className="eb-start-section-head">
            <span className="eb-start-section-label">{t("常用网站", "Favorites")}</span>
            <div className="eb-start-section-actions">
              {onOpenSettings && (
                <button
                  type="button"
                  className="eb-start-section-action eb-start-import-action"
                  onClick={onOpenSettings}
                >
                  <svg width="12.5" height="12.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <circle cx="8" cy="8" r="2.2" />
                    <path d="M8 2.2v1.5m0 8.6v1.5M2.2 8h1.5m8.6 0h1.5M3.9 3.9l1.1 1.1m6 6 1.1 1.1M12.1 3.9 11 5m-6 6-1.1 1.1" />
                  </svg>
                  <span>{library.bookmarks.length === 0 && library.history.length === 0 ? t("内置浏览器设置 / 导入 Chrome", "Built-in Browser Settings / Import Chrome") : t("内置浏览器设置", "Built-in Browser Settings")}</span>
                </button>
              )}
              {library.quickSitesCustomized && (
                <button
                  type="button"
                  className="eb-start-section-action"
                  onClick={handleResetSites}
                >
                  {t("恢复默认", "Reset Defaults")}
                </button>
              )}
            </div>
          </div>

          <div className="eb-site-grid">
            {library.quickSites.map((site) => {
              const colorIdx = hashBrowserColorIndex(displayBrowserHost(site.url) || site.label);
              return (
                <div key={site.id} className="eb-site-tile-wrap">
                  <button
                    type="button"
                    className="eb-site-tile"
                    title={t("{label}\n{host}\n点击打开 · ⌘ 点击新建页签", "{label}\n{host}\nClick to open · ⌘-click for new tab", { label: site.label, host: displayBrowserHost(site.url) })}
                    onClick={(e) => handleSiteClick(e, site.url)}
                  >
                    <QuickSiteIconBadge site={site} colorIdx={colorIdx} />
                    <span className="eb-site-label">{site.label}</span>
                  </button>
                  <button
                    type="button"
                    className="eb-site-remove"
                    title={t("移除 {label}", "Remove {label}", { label: site.label })}
                    aria-label={t("移除快捷方式 {label}", "Remove shortcut {label}", { label: site.label })}
                    onClick={(e) => {
                      e.stopPropagation();
                      handleRemoveSite(site.id);
                    }}
                  >
                    <svg width="9" height="9" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round">
                      <path d="M3 3 9 9M9 3 3 9" />
                    </svg>
                  </button>
                </div>
              );
            })}

            {library.quickSites.length < MAX_QUICK_SITES && (
              <button
                type="button"
                className="eb-site-tile eb-site-tile-add"
                data-active={addingOpen ? "true" : undefined}
                title={t("添加常用网站快捷方式", "Add favorite site shortcut")}
                onClick={() => {
                  setAddingOpen((v) => !v);
                  setAddError("");
                }}
              >
                <span className="eb-site-icon eb-site-icon-add" aria-hidden="true">
                  <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round">
                    <path d="M8 3.5v9M3.5 8h9" />
                  </svg>
                </span>
                <span className="eb-site-label">{t("添加", "Add")}</span>
              </button>
            )}
          </div>

          {addingOpen && (
            <form
              className="eb-add-site-card"
              onSubmit={handleAddSiteSubmit}
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  e.preventDefault();
                  setAddingOpen(false);
                  setAddError("");
                }
              }}
            >
              <div className="eb-add-site-fields">
                <input
                  ref={addUrlRef}
                  type="text"
                  className="eb-add-site-input"
                  value={addUrl}
                  placeholder={t("网址，如 linear.app", "URL, e.g. linear.app")}
                  onCompositionStart={ime.onCompositionStart}
                  onCompositionEnd={ime.onCompositionEnd}
                  onBlur={ime.onBlur}
                  onKeyDown={(e) => {
                    if (ime.shouldIgnoreKeyDown(e, { stopPropagationOnGhost: true })) {
                      if (e.key === "Escape") e.stopPropagation();
                    }
                  }}
                  onChange={(e) => {
                    setAddUrl(e.target.value);
                    if (addError) setAddError("");
                  }}
                />
                <input
                  type="text"
                  className="eb-add-site-input eb-add-site-name"
                  value={addLabel}
                  placeholder={t("名称（可选）", "Name (optional)")}
                  onCompositionStart={ime.onCompositionStart}
                  onCompositionEnd={ime.onCompositionEnd}
                  onBlur={ime.onBlur}
                  onKeyDown={(e) => {
                    if (ime.shouldIgnoreKeyDown(e, { stopPropagationOnGhost: true })) {
                      if (e.key === "Escape") e.stopPropagation();
                    }
                  }}
                  onChange={(e) => setAddLabel(e.target.value)}
                />
                <div className="eb-add-site-actions">
                  <button
                    type="button"
                    className="eb-add-site-btn"
                    data-tone="ghost"
                    onClick={() => {
                      setAddingOpen(false);
                      setAddError("");
                    }}
                  >
                    {t("取消", "Cancel")}
                  </button>
                  <button
                    type="submit"
                    className="eb-add-site-btn"
                    data-tone="primary"
                    disabled={!addUrl.trim()}
                  >
                    {t("保存", "Save")}
                  </button>
                </div>
              </div>
              {addError && <div className="eb-add-site-error">{addError}</div>}
            </form>
          )}
        </section>

        {/* Conditional Waiting Takeover Attention Card */}
        {awaitingTabs.length > 0 && (
          <section className="eb-start-section" aria-label={t("等待接管", "Awaiting Takeover")}>
            <div className="eb-start-section-head">
              <span className="eb-start-section-label">{t("等待你接管", "Waiting for Your Takeover")}</span>
            </div>
            <div className="eb-takeover-card-list">
              {awaitingTabs.slice(0, 3).map((tab) => (
                <button
                  key={`await:${tab.tabId}`}
                  type="button"
                  className="eb-takeover-card"
                  onClick={() => onActivateTab(tab.tabId)}
                >
                  <span className="eb-takeover-card-dot" aria-hidden="true" />
                  <span className="eb-takeover-card-copy">
                    <span className="eb-takeover-card-title">{displayTabTitle(tab, t)}</span>
                    <span className="eb-takeover-card-meta">
                      {tab.owner.agentName || t("伙伴", "Partner")} · {tab.takeoverReason ? getTakeoverReasonText(tab.takeoverReason, t) : t("等待操作", "Action Required")}
                      {tab.takeoverSummary ? ` · ${tab.takeoverSummary}` : ""}
                    </span>
                  </span>
                  <span className="eb-takeover-card-cta">{t("去处理", "Handle")}</span>
                </button>
              ))}
            </div>
          </section>
        )}

        {/* Conditional Active Open Tabs Card Grid */}
        {visibleOpenTabs.length > 0 && (
          <section className="eb-start-section" aria-label={t("打开中的页签", "Open Tabs")}>
            <div className="eb-start-section-head">
              <span className="eb-start-section-label">{t("打开中的页签（{count}）", "Open Tabs ({count})", { count: openNonBlankTabs.length })}</span>
              {onOpenGroupsDrawer && openNonBlankTabs.length > 0 && (
                <button
                  type="button"
                  className="eb-start-section-action"
                  onClick={onOpenGroupsDrawer}
                >
                  {t("按任务管理", "Manage by Task")}
                </button>
              )}
            </div>
            <div className="eb-open-tabs-grid">
              {visibleOpenTabs.map((tab) => {
                const isAgent = tab.owner.kind === "agent";
                const agentInitial = (tab.owner.agentName || t("伙", "P")).slice(0, 1);
                const showDot = isAgent && (
                  tab.controlState === "agent"
                  || tab.controlState === "awaiting_human"
                  || tab.controlState === "human"
                );
                return (
                  <button
                    key={tab.tabId}
                    type="button"
                    className="eb-open-tab-card"
                    data-group-color={isAgent ? String(tab.owner.groupColorIndex ?? 0) : undefined}
                    onClick={() => onActivateTab(tab.tabId)}
                  >
                    <span className="eb-open-tab-leading">
                      {isAgent ? (
                        <span className="eb-tab-agent-badge" aria-hidden="true">{agentInitial}</span>
                      ) : (
                        <BrowserFavicon
                          url={isBlankBrowserUrl(tab.url) ? undefined : tab.url}
                          size={14}
                          className="eb-tab-favicon"
                          fallback={(
                            <svg className="eb-tab-globe" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden="true">
                              <circle cx="8" cy="8" r="5.5" />
                              <path d="M2.8 8h10.4M8 2.5c1.5 1.5 2.3 3.4 2.3 5.5S9.5 12 8 13.5C6.5 12 5.7 10.1 5.7 8S6.5 4 8 2.5Z" />
                            </svg>
                          )}
                        />
                      )}
                      {showDot && <span className="eb-tab-state-dot" data-state={tab.controlState} />}
                    </span>
                    <span className="eb-open-tab-copy">
                      <span className="eb-open-tab-title">{displayTabTitle(tab, t)}</span>
                      <span className="eb-open-tab-meta">
                        {isAgent
                          ? `${tab.owner.taskTitle || t("对话", "Chat")} · ${tab.owner.agentName || t("伙伴", "Partner")}`
                          : displayBrowserHost(tab.url)}
                      </span>
                    </span>
                    <svg className="eb-open-tab-chevron" width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      <path d="M4.5 2.5 8 6l-3.5 3.5" />
                    </svg>
                  </button>
                );
              })}
            </div>
          </section>
        )}

        {/* Quiet macOS Keyboard Shortcut Footer (Wide / Fullscreen Mode) */}
        {!compact && (
          <footer className="eb-start-shortcuts" aria-label={t("常用快捷键", "Keyboard Shortcuts")}>
            <span className="eb-start-shortcut-item">
              <kbd className="eb-start-kbd">⌘L</kbd>
              <span>{t("地址栏", "Address Bar")}</span>
            </span>
            <span className="eb-start-shortcut-sep" aria-hidden="true" />
            <span className="eb-start-shortcut-item">
              <kbd className="eb-start-kbd">⌘T</kbd>
              <span>{t("新建页签", "New Tab")}</span>
            </span>
            <span className="eb-start-shortcut-sep" aria-hidden="true" />
            <span className="eb-start-shortcut-item">
              <kbd className="eb-start-kbd">⌘W</kbd>
              <span>{t("关闭页签", "Close Tab")}</span>
            </span>
            <span className="eb-start-shortcut-sep" aria-hidden="true" />
            <span className="eb-start-shortcut-item">
              <kbd className="eb-start-kbd">⌘R</kbd>
              <span>{t("刷新", "Reload")}</span>
            </span>
          </footer>
        )}
      </div>
    </div>
  );
}
