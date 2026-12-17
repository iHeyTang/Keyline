import { invoke } from "@tauri-apps/api/core";
import { useCallback, useEffect, useMemo, useState } from "react";
import { CapsuleSelect, Modal, Switch } from "../../packages/ui/index.js";
import { tr as i18nTr, useI18n } from "../shared/i18n";
import {
  applyChromeImportResult,
  collectPreferredCookieDomains,
  getBrowserLibrarySnapshot,
  type ChromeImportMergeSummary,
  type ChromeImportRequest,
  type ChromeImportResult,
  type ChromeProfileSummary,
} from "../shared/browser-library";

export interface BrowserChromeImportModalProps {
  open: boolean;
  onClose: () => void;
  activeTabHasLivePage?: boolean;
  onReloadActiveTab?: () => void;
  onImported?: (summary: ChromeImportMergeSummary, raw: ChromeImportResult) => void;
}

interface CompletedImportOutcome {
  raw: ChromeImportResult;
  merged: ChromeImportMergeSummary;
}

function profileKey(profile: ChromeProfileSummary): string {
  return `${profile.browserId}::${profile.profileDir}`;
}

function profileSelectLabel(profile: ChromeProfileSummary): string {
  if (profile.email && !profile.displayName.includes(profile.email)) {
    return `${profile.browserName} · ${profile.displayName} (${profile.email})`;
  }
  return `${profile.browserName} · ${profile.displayName}`;
}

function errorMessage(err: unknown): string {
  if (typeof err === "string" && err.trim()) return err;
  if (err && typeof err === "object" && "message" in err && typeof (err as { message?: unknown }).message === "string") {
    return (err as { message: string }).message;
  }
  return i18nTr("导入过程中出现错误，请稍后重试。", "An error occurred during import. Please try again.");
}

function ChromeEmblem() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="8" cy="8" r="5.75" />
      <circle cx="8" cy="8" r="2.25" />
      <path d="M8 5.75h5.29M9.95 9.13 7.3 13.71M6.05 9.13 3.41 4.54" />
    </svg>
  );
}

export function BrowserChromeImportModal({
  open,
  onClose,
  activeTabHasLivePage = false,
  onReloadActiveTab,
  onImported,
}: BrowserChromeImportModalProps) {
  const { tr } = useI18n();
  const [profiles, setProfiles] = useState<ChromeProfileSummary[]>([]);
  const [loadingProfiles, setLoadingProfiles] = useState(false);
  const [selectedKey, setSelectedKey] = useState("");
  const [importBookmarks, setImportBookmarks] = useState(true);
  const [addToQuickSites, setAddToQuickSites] = useState(true);
  const [importCookies, setImportCookies] = useState(true);
  const [cookieScope, setCookieScope] = useState<"all" | "domains">("all");
  const [importHistory, setImportHistory] = useState(true);
  const [importing, setImporting] = useState(false);
  const [error, setError] = useState("");
  const [outcome, setOutcome] = useState<CompletedImportOutcome | null>(null);

  const loadProfiles = useCallback(async () => {
    setLoadingProfiles(true);
    setError("");
    try {
      const list = await invoke<ChromeProfileSummary[]>("browser_chrome_list_profiles");
      const safeList = Array.isArray(list) ? list : [];
      setProfiles(safeList);
      setSelectedKey((prev) => {
        if (prev && safeList.some((p) => profileKey(p) === prev)) return prev;
        return safeList[0] ? profileKey(safeList[0]) : "";
      });
    } catch (err) {
      setError(errorMessage(err));
      setProfiles([]);
      setSelectedKey("");
    } finally {
      setLoadingProfiles(false);
    }
  }, []);

  useEffect(() => {
    if (!open) return;
    setOutcome(null);
    setError("");
    void loadProfiles();
  }, [open, loadProfiles]);

  const selectedProfile = useMemo(
    () => profiles.find((p) => profileKey(p) === selectedKey) ?? profiles[0] ?? null,
    [profiles, selectedKey],
  );

  useEffect(() => {
    if (!selectedProfile) return;
    setImportBookmarks(selectedProfile.hasBookmarks || selectedProfile.hasTopSites);
    setImportCookies(selectedProfile.hasCookies);
    setImportHistory(selectedProfile.hasHistory);
  }, [selectedProfile?.browserId, selectedProfile?.profileDir]);

  const nothingSelected = !importBookmarks && !importCookies && !importHistory;

  const handleImport = async () => {
    if (!selectedProfile || importing || nothingSelected) return;
    setImporting(true);
    setError("");
    try {
      const library = getBrowserLibrarySnapshot();
      const request: ChromeImportRequest = {
        browserId: selectedProfile.browserId,
        profileDir: selectedProfile.profileDir,
        importBookmarks,
        importTopSites: importBookmarks && addToQuickSites,
        importHistory,
        importCookies,
        cookieScope,
        cookieDomains: cookieScope === "domains" ? collectPreferredCookieDomains(library) : [],
        historyLimit: 2000,
      };
      const raw = await invoke<ChromeImportResult>("browser_chrome_import", { request });
      const merged = applyChromeImportResult(raw, {
        mergeBookmarks: importBookmarks,
        addToQuickSites: importBookmarks && addToQuickSites,
        mergeHistory: importHistory,
      });
      setOutcome({ raw, merged });
      onImported?.(merged, raw);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setImporting(false);
    }
  };

  const handleClose = () => {
    if (importing) return;
    onClose();
  };

  if (!open) return null;

  const actions = outcome ? (
    <div className="eb-import-footer">
      <button
        type="button"
        className="eb-import-btn eb-import-btn-ghost"
        onClick={() => {
          setOutcome(null);
          setError("");
        }}
      >
        {tr("继续导入", "Import More")}
      </button>
      <div className="eb-import-footer-right">
        {activeTabHasLivePage && outcome.raw.cookiesImported > 0 && onReloadActiveTab ? (
          <>
            <button
              type="button"
              className="eb-import-btn eb-import-btn-ghost"
              onClick={handleClose}
            >
              {tr("完成", "Done")}
            </button>
            <button
              type="button"
              className="eb-import-btn eb-import-btn-primary"
              onClick={() => {
                onReloadActiveTab();
                handleClose();
              }}
            >
              {tr("完成并刷新当前页", "Done & Reload Page")}
            </button>
          </>
        ) : (
          <button
            type="button"
            className="eb-import-btn eb-import-btn-primary"
            onClick={handleClose}
          >
            {tr("完成", "Done")}
          </button>
        )}
      </div>
    </div>
  ) : (
    <div className="eb-import-footer">
      <div />
      <div className="eb-import-footer-right">
        <button
          type="button"
          className="eb-import-btn eb-import-btn-ghost"
          disabled={importing}
          onClick={handleClose}
        >
          {tr("取消", "Cancel")}
        </button>
        <button
          type="button"
          className="eb-import-btn eb-import-btn-primary"
          disabled={importing || loadingProfiles || !selectedProfile || nothingSelected}
          onClick={() => { void handleImport(); }}
        >
          {importing ? tr("正在导入…", "Importing…") : tr("一键导入", "Import Now")}
        </button>
      </div>
    </div>
  );

  return (
    <Modal
      open={open}
      onCancel={handleClose}
      onClick={(event) => {
        if (event.target === event.currentTarget && !importing) {
          handleClose();
        }
      }}
      className="eb-import-modal"
      title={tr("从 Chrome 导入", "Import from Chrome")}
      description={tr("将书签、浏览历史与站点登录态迁入 Keyline 共享浏览器。", "Bring bookmarks, browsing history, and site sign-in sessions into Keyline's shared browser.")}
      actions={actions}
    >
      {outcome ? (
        <div className="eb-import-result">
          <div className="eb-import-result-banner">
            <span className="eb-import-result-check" aria-hidden="true">
              <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round">
                <path d="M3.5 8.5 6.5 11.5 12.5 4.5" />
              </svg>
            </span>
            <div className="eb-import-result-copy">
              <strong>{tr("已完成导入", "Import Complete")}</strong>
              <span>{outcome.raw.browserName} · {outcome.raw.profileName}</span>
            </div>
          </div>

          <div className="eb-import-stats">
            <div className="eb-import-stat-card">
              <span className="eb-import-stat-label">{tr("书签", "Bookmarks")}</span>
              <strong className="eb-import-stat-value">+{outcome.merged.bookmarksAdded}</strong>
              <span className="eb-import-stat-meta">{tr("共 {count} 项", "{count} total", { count: outcome.merged.bookmarksTotal })}</span>
            </div>
            <div className="eb-import-stat-card">
              <span className="eb-import-stat-label">{tr("常用网站", "Quick Sites")}</span>
              <strong className="eb-import-stat-value">+{outcome.merged.quickSitesAdded}</strong>
              <span className="eb-import-stat-meta">{tr("起始页快捷方式", "Start page shortcuts")}</span>
            </div>
            <div className="eb-import-stat-card">
              <span className="eb-import-stat-label">{tr("登录态", "Sign-in Sessions")}</span>
              <strong className="eb-import-stat-value">
                {outcome.raw.cookiesStatus === "imported"
                  ? tr("{count} 条", "{count}", { count: outcome.raw.cookiesImported })
                  : outcome.raw.cookiesStatus === "keychain_denied"
                    ? tr("未授权", "Denied")
                    : outcome.raw.cookiesStatus === "skipped"
                      ? tr("已跳过", "Skipped")
                      : tr("0 条", "0")}
              </strong>
              <span className="eb-import-stat-meta">
                {outcome.raw.cookiesStatus === "imported"
                  ? tr(
                      "覆盖 {count} 个站点",
                      outcome.raw.cookiesDomains === 1 ? "Across {count} site" : "Across {count} sites",
                      { count: outcome.raw.cookiesDomains },
                    )
                  : outcome.raw.cookiesStatus === "keychain_denied"
                    ? tr("钥匙串未允许", "Keychain access denied")
                    : tr("未写入新 Cookie", "No new cookies added")}
              </span>
            </div>
            <div className="eb-import-stat-card">
              <span className="eb-import-stat-label">{tr("浏览历史", "Browsing History")}</span>
              <strong className="eb-import-stat-value">+{outcome.merged.historyAdded}</strong>
              <span className="eb-import-stat-meta">{tr("共 {count} 条", "{count} total", { count: outcome.merged.historyTotal })}</span>
            </div>
          </div>

          {(outcome.raw.cookiesMessage || outcome.raw.warnings.length > 0) && (
            <div className="eb-import-notice" role="status">
              {outcome.raw.cookiesMessage && <div>{outcome.raw.cookiesMessage}</div>}
              {outcome.raw.warnings.map((w, idx) => (
                <div key={idx}>{w}</div>
              ))}
            </div>
          )}

          {outcome.raw.cookiesImported > 0 && (
            <p className="eb-import-footnote">
              {tr(
                "登录态已写入共享浏览器存储，你与伙伴均可直接复用；少数仅靠本地缓存保活的站点可能需要重新登录一次。",
                "Sign-in sessions have been saved to the shared browser storage for both you and your Partners. A few sites that rely solely on local cache may require signing in again.",
              )}
            </p>
          )}
        </div>
      ) : (
        <div className="eb-import-body">
          {/* Source Browser Profile */}
          <div className="eb-import-section">
            <div className="eb-import-section-row">
              <span className="eb-import-field-label">{tr("数据来源", "Source")}</span>
              <button
                type="button"
                className="eb-import-refresh-btn"
                disabled={loadingProfiles || importing}
                onClick={() => { void loadProfiles(); }}
              >
                {loadingProfiles ? tr("检测中…", "Detecting…") : tr("重新检测", "Rescan")}
              </button>
            </div>

            {loadingProfiles && profiles.length === 0 ? (
              <div className="eb-import-empty-box">{tr("正在扫描本机 Chrome 配置文件…", "Scanning local Chrome profiles…")}</div>
            ) : profiles.length === 0 ? (
              <div className="eb-import-empty-box">
                {tr(
                  "未检测到本机 Chrome（或 Arc / Edge / Brave）用户配置目录。请确认已安装并至少打开过一次浏览器。",
                  "No local Chrome (or Arc / Edge / Brave) user profile was detected. Make sure the browser is installed and has been opened at least once.",
                )}
              </div>
            ) : selectedProfile && (
              <div className="eb-import-source-row">
                <span className="eb-import-source-icon" aria-hidden="true">
                  <ChromeEmblem />
                </span>
                <div className="eb-import-source-copy">
                  <span className="eb-import-source-title">
                    {selectedProfile.browserName} · {selectedProfile.displayName}
                  </span>
                  <span className="eb-import-source-sub">
                    {selectedProfile.email || selectedProfile.profileDir}
                  </span>
                </div>
                {profiles.length > 1 && (
                  <CapsuleSelect
                    variant="compact"
                    className="eb-import-source-picker"
                    value={profileKey(selectedProfile)}
                    selectedLabel={tr("切换配置", "Switch Profile")}
                    disabled={importing}
                    onChange={(e) => setSelectedKey(e.target.value)}
                    aria-label={tr("切换源浏览器配置文件", "Switch source browser profile")}
                  >
                    {profiles.map((p) => (
                      <option key={profileKey(p)} value={profileKey(p)}>
                        {profileSelectLabel(p)}
                      </option>
                    ))}
                  </CapsuleSelect>
                )}
              </div>
            )}
          </div>

          {/* Native macOS Grouped Options List */}
          {selectedProfile && (
            <div className="eb-import-section">
              <span className="eb-import-field-label">{tr("导入内容", "What to Import")}</span>
              <div className="eb-import-group">
                {/* 1. Bookmarks & Quick Sites */}
                <div className="eb-import-row" data-enabled={importBookmarks ? "true" : "false"}>
                  <div className="eb-import-row-main">
                    <div className="eb-import-row-copy">
                      <div className="eb-import-row-heading">
                        <span className="eb-import-row-title">{tr("书签与常用网站", "Bookmarks & Quick Sites")}</span>
                        {selectedProfile.bookmarkCount > 0 && (
                          <span className="eb-import-row-count">{selectedProfile.bookmarkCount}</span>
                        )}
                      </div>
                      <span className="eb-import-row-desc">
                        {tr("保留书签栏与文件夹层级，自动开启轻量书签栏", "Preserves bookmarks bar and folders, and enables the compact bookmarks bar")}
                      </span>
                    </div>
                    <Switch
                      checked={importBookmarks}
                      disabled={importing || (!selectedProfile.hasBookmarks && !selectedProfile.hasTopSites)}
                      aria-label={tr("导入书签与常用网站", "Import bookmarks and quick sites")}
                      onChange={(e) => setImportBookmarks(e.target.checked)}
                    />
                  </div>
                  {importBookmarks && (
                    <label className="eb-import-row-subcheck">
                      <input
                        type="checkbox"
                        className="keyline-checkbox"
                        checked={addToQuickSites}
                        disabled={importing}
                        onChange={(e) => setAddToQuickSites(e.target.checked)}
                      />
                      <span>{tr("同时将常访问站点补充到起始页「常用网站」", 'Also add frequently visited sites to Start Page "Quick Sites"')}</span>
                    </label>
                  )}
                </div>

                {/* 2. Cookies / Login Sessions */}
                <div className="eb-import-row" data-enabled={importCookies ? "true" : "false"}>
                  <div className="eb-import-row-main">
                    <div className="eb-import-row-copy">
                      <div className="eb-import-row-heading">
                        <span className="eb-import-row-title">{tr("站点登录态", "Site Sign-in Sessions")}</span>
                        <span className="eb-import-row-count">Cookies</span>
                      </div>
                      <span className="eb-import-row-desc">
                        {tr("你与伙伴共享登录状态 · 首次需钥匙串授权", "Shared between you and your Partners · Keychain approval required once")}
                      </span>
                    </div>
                    <Switch
                      checked={importCookies}
                      disabled={importing || !selectedProfile.hasCookies}
                      aria-label={tr("导入站点登录态", "Import site sign-in sessions")}
                      onChange={(e) => setImportCookies(e.target.checked)}
                    />
                  </div>
                  {importCookies && (
                    <div className="eb-import-seg" role="radiogroup" aria-label={tr("登录态导入范围", "Sign-in session import scope")}>
                      <button
                        type="button"
                        role="radio"
                        aria-checked={cookieScope === "all"}
                        className="eb-import-seg-btn"
                        data-active={cookieScope === "all" ? "true" : undefined}
                        disabled={importing}
                        onClick={() => setCookieScope("all")}
                      >
                        {tr("全部站点", "All Sites")}
                      </button>
                      <button
                        type="button"
                        role="radio"
                        aria-checked={cookieScope === "domains"}
                        className="eb-import-seg-btn"
                        data-active={cookieScope === "domains" ? "true" : undefined}
                        disabled={importing}
                        onClick={() => setCookieScope("domains")}
                      >
                        {tr("仅书签与常用站点", "Bookmarks & Quick Sites Only")}
                      </button>
                    </div>
                  )}
                </div>

                {/* 3. Browsing History */}
                <div className="eb-import-row" data-enabled={importHistory ? "true" : "false"}>
                  <div className="eb-import-row-main">
                    <div className="eb-import-row-copy">
                      <div className="eb-import-row-heading">
                        <span className="eb-import-row-title">{tr("浏览历史", "Browsing History")}</span>
                      </div>
                      <span className="eb-import-row-desc">
                        {tr("导入最近 2,000 条访问记录，用于地址栏即时联想", "Import the last 2,000 visits for instant address bar suggestions")}
                      </span>
                    </div>
                    <Switch
                      checked={importHistory}
                      disabled={importing || !selectedProfile.hasHistory}
                      aria-label={tr("导入浏览历史", "Import browsing history")}
                      onChange={(e) => setImportHistory(e.target.checked)}
                    />
                  </div>
                </div>
              </div>
            </div>
          )}

          {importing && importCookies && (
            <div className="eb-import-progress-hint" role="status">
              {tr(
                "正在读取并写入登录态；如弹出系统钥匙串授权框，请点击「允许」或使用触控 ID。",
                'Reading and importing sign-in sessions. If a macOS Keychain prompt appears, click "Allow" or use Touch ID.',
              )}
            </div>
          )}

          {error && (
            <div className="eb-import-error" role="alert">
              {error}
            </div>
          )}
        </div>
      )}
    </Modal>
  );
}
