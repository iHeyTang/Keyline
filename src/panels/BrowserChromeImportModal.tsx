import { invoke } from "@tauri-apps/api/core";
import { useCallback, useEffect, useMemo, useState } from "react";
import { CapsuleSelect, Modal, Switch } from "../../packages/ui/index.js";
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
  return "导入过程中出现错误，请稍后重试。";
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
        继续导入
      </button>
      <div className="eb-import-footer-right">
        {activeTabHasLivePage && outcome.raw.cookiesImported > 0 && onReloadActiveTab ? (
          <>
            <button
              type="button"
              className="eb-import-btn eb-import-btn-ghost"
              onClick={handleClose}
            >
              完成
            </button>
            <button
              type="button"
              className="eb-import-btn eb-import-btn-primary"
              onClick={() => {
                onReloadActiveTab();
                handleClose();
              }}
            >
              完成并刷新当前页
            </button>
          </>
        ) : (
          <button
            type="button"
            className="eb-import-btn eb-import-btn-primary"
            onClick={handleClose}
          >
            完成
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
          取消
        </button>
        <button
          type="button"
          className="eb-import-btn eb-import-btn-primary"
          disabled={importing || loadingProfiles || !selectedProfile || nothingSelected}
          onClick={() => { void handleImport(); }}
        >
          {importing ? "正在导入…" : "一键导入"}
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
      title="从 Chrome 导入"
      description="将书签、浏览历史与站点登录态迁入 Keyline 共享浏览器。"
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
              <strong>已完成导入</strong>
              <span>{outcome.raw.browserName} · {outcome.raw.profileName}</span>
            </div>
          </div>

          <div className="eb-import-stats">
            <div className="eb-import-stat-card">
              <span className="eb-import-stat-label">书签</span>
              <strong className="eb-import-stat-value">+{outcome.merged.bookmarksAdded}</strong>
              <span className="eb-import-stat-meta">共 {outcome.merged.bookmarksTotal} 项</span>
            </div>
            <div className="eb-import-stat-card">
              <span className="eb-import-stat-label">常用网站</span>
              <strong className="eb-import-stat-value">+{outcome.merged.quickSitesAdded}</strong>
              <span className="eb-import-stat-meta">起始页快捷方式</span>
            </div>
            <div className="eb-import-stat-card">
              <span className="eb-import-stat-label">登录态</span>
              <strong className="eb-import-stat-value">
                {outcome.raw.cookiesStatus === "imported"
                  ? `${outcome.raw.cookiesImported} 条`
                  : outcome.raw.cookiesStatus === "keychain_denied"
                    ? "未授权"
                    : outcome.raw.cookiesStatus === "skipped"
                      ? "已跳过"
                      : "0 条"}
              </strong>
              <span className="eb-import-stat-meta">
                {outcome.raw.cookiesStatus === "imported"
                  ? `覆盖 ${outcome.raw.cookiesDomains} 个站点`
                  : outcome.raw.cookiesStatus === "keychain_denied"
                    ? "钥匙串未允许"
                    : "未写入新 Cookie"}
              </span>
            </div>
            <div className="eb-import-stat-card">
              <span className="eb-import-stat-label">浏览历史</span>
              <strong className="eb-import-stat-value">+{outcome.merged.historyAdded}</strong>
              <span className="eb-import-stat-meta">共 {outcome.merged.historyTotal} 条</span>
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
              登录态已写入共享浏览器存储，你与伙伴均可直接复用；少数仅靠本地缓存保活的站点可能需要重新登录一次。
            </p>
          )}
        </div>
      ) : (
        <div className="eb-import-body">
          {/* Source Browser Profile */}
          <div className="eb-import-section">
            <div className="eb-import-section-row">
              <span className="eb-import-field-label">数据来源</span>
              <button
                type="button"
                className="eb-import-refresh-btn"
                disabled={loadingProfiles || importing}
                onClick={() => { void loadProfiles(); }}
              >
                {loadingProfiles ? "检测中…" : "重新检测"}
              </button>
            </div>

            {loadingProfiles && profiles.length === 0 ? (
              <div className="eb-import-empty-box">正在扫描本机 Chrome 配置文件…</div>
            ) : profiles.length === 0 ? (
              <div className="eb-import-empty-box">
                未检测到本机 Chrome（或 Arc / Edge / Brave）用户配置目录。请确认已安装并至少打开过一次浏览器。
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
                    selectedLabel="切换配置"
                    disabled={importing}
                    onChange={(e) => setSelectedKey(e.target.value)}
                    aria-label="切换源浏览器配置文件"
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
              <span className="eb-import-field-label">导入内容</span>
              <div className="eb-import-group">
                {/* 1. Bookmarks & Quick Sites */}
                <div className="eb-import-row" data-enabled={importBookmarks ? "true" : "false"}>
                  <div className="eb-import-row-main">
                    <div className="eb-import-row-copy">
                      <div className="eb-import-row-heading">
                        <span className="eb-import-row-title">书签与常用网站</span>
                        {selectedProfile.bookmarkCount > 0 && (
                          <span className="eb-import-row-count">{selectedProfile.bookmarkCount}</span>
                        )}
                      </div>
                      <span className="eb-import-row-desc">
                        保留书签栏与文件夹层级，自动开启轻量书签栏
                      </span>
                    </div>
                    <Switch
                      checked={importBookmarks}
                      disabled={importing || (!selectedProfile.hasBookmarks && !selectedProfile.hasTopSites)}
                      aria-label="导入书签与常用网站"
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
                      <span>同时将常访问站点补充到起始页「常用网站」</span>
                    </label>
                  )}
                </div>

                {/* 2. Cookies / Login Sessions */}
                <div className="eb-import-row" data-enabled={importCookies ? "true" : "false"}>
                  <div className="eb-import-row-main">
                    <div className="eb-import-row-copy">
                      <div className="eb-import-row-heading">
                        <span className="eb-import-row-title">站点登录态</span>
                        <span className="eb-import-row-count">Cookies</span>
                      </div>
                      <span className="eb-import-row-desc">
                        你与伙伴共享登录状态 · 首次需钥匙串授权
                      </span>
                    </div>
                    <Switch
                      checked={importCookies}
                      disabled={importing || !selectedProfile.hasCookies}
                      aria-label="导入站点登录态"
                      onChange={(e) => setImportCookies(e.target.checked)}
                    />
                  </div>
                  {importCookies && (
                    <div className="eb-import-seg" role="radiogroup" aria-label="登录态导入范围">
                      <button
                        type="button"
                        role="radio"
                        aria-checked={cookieScope === "all"}
                        className="eb-import-seg-btn"
                        data-active={cookieScope === "all" ? "true" : undefined}
                        disabled={importing}
                        onClick={() => setCookieScope("all")}
                      >
                        全部站点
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
                        仅书签与常用站点
                      </button>
                    </div>
                  )}
                </div>

                {/* 3. Browsing History */}
                <div className="eb-import-row" data-enabled={importHistory ? "true" : "false"}>
                  <div className="eb-import-row-main">
                    <div className="eb-import-row-copy">
                      <div className="eb-import-row-heading">
                        <span className="eb-import-row-title">浏览历史</span>
                      </div>
                      <span className="eb-import-row-desc">
                        导入最近 2,000 条访问记录，用于地址栏即时联想
                      </span>
                    </div>
                    <Switch
                      checked={importHistory}
                      disabled={importing || !selectedProfile.hasHistory}
                      aria-label="导入浏览历史"
                      onChange={(e) => setImportHistory(e.target.checked)}
                    />
                  </div>
                </div>
              </div>
            </div>
          )}

          {importing && importCookies && (
            <div className="eb-import-progress-hint" role="status">
              正在读取并写入登录态；如弹出系统钥匙串授权框，请点击「允许」或使用触控 ID。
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
