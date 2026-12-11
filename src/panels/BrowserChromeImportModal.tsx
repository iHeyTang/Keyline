import { invoke } from "@tauri-apps/api/core";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Button, CapsuleSelect, Modal } from "../../packages/ui/index.js";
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

function profileOptionLabel(profile: ChromeProfileSummary): string {
  const parts = [profile.browserName, profile.displayName];
  if (profile.email && !profile.displayName.includes(profile.email)) {
    parts.push(`(${profile.email})`);
  }
  return parts.join(" · ");
}

function errorMessage(err: unknown): string {
  if (typeof err === "string" && err.trim()) return err;
  if (err && typeof err === "object" && "message" in err && typeof (err as { message?: unknown }).message === "string") {
    return (err as { message: string }).message;
  }
  return "导入过程中出现错误，请稍后重试。";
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

  // Keep checkboxes aligned with what the selected profile actually contains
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
    <>
      <Button
        variant="capsule"
        onClick={() => {
          setOutcome(null);
          setError("");
        }}
      >
        继续导入其他配置
      </Button>
      {activeTabHasLivePage && outcome.raw.cookiesImported > 0 && onReloadActiveTab ? (
        <>
          <Button variant="capsule" onClick={handleClose}>
            完成
          </Button>
          <Button
            variant="filled"
            onClick={() => {
              onReloadActiveTab();
              handleClose();
            }}
          >
            完成并刷新当前页
          </Button>
        </>
      ) : (
        <Button variant="filled" onClick={handleClose}>
          完成
        </Button>
      )}
    </>
  ) : (
    <>
      <Button variant="capsule" disabled={importing} onClick={handleClose}>
        取消
      </Button>
      <Button
        variant="filled"
        disabled={importing || loadingProfiles || !selectedProfile || nothingSelected}
        onClick={() => { void handleImport(); }}
      >
        {importing ? "正在导入…" : "一键导入"}
      </Button>
    </>
  );

  return (
    <Modal
      open={open}
      onCancel={handleClose}
      className="eb-import-modal"
      title="从 Chrome 导入浏览器数据"
      description="将常用网站、书签、浏览历史与站点登录态一键迁移到 Keyline 共享浏览器。"
      actions={actions}
    >
      {outcome ? (
        <div className="eb-import-result">
          <div className="eb-import-result-banner">
            <span className="eb-import-result-check" aria-hidden="true">
              <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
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
              <span className="eb-import-stat-meta">书签库共 {outcome.merged.bookmarksTotal} 项</span>
            </div>
            <div className="eb-import-stat-card">
              <span className="eb-import-stat-label">常用网站</span>
              <strong className="eb-import-stat-value">+{outcome.merged.quickSitesAdded}</strong>
              <span className="eb-import-stat-meta">已补充到起始页</span>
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
              <span className="eb-import-stat-meta">地址栏联想共 {outcome.merged.historyTotal} 条</span>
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
              提示：导入的 Cookie 已写入 Keyline 共享浏览器存储，你与伙伴页签均可复用；少数仅靠本地缓存（LocalStorage）维持登录的站点可能需要重新登录一次。
            </p>
          )}
        </div>
      ) : (
        <div className="eb-import-body">
          {/* Profile Selector */}
          <div className="eb-import-section">
            <div className="eb-import-section-row">
              <span className="eb-import-field-label">源浏览器与配置文件</span>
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
            ) : (
              <div className="eb-import-profile-card">
                <div className="eb-import-profile-select-row">
                  <CapsuleSelect
                    className="eb-import-profile-select"
                    value={selectedProfile ? profileKey(selectedProfile) : ""}
                    selectedLabel={selectedProfile ? profileOptionLabel(selectedProfile) : "选择配置文件"}
                    disabled={importing}
                    onChange={(e) => setSelectedKey(e.target.value)}
                    aria-label="选择源浏览器配置文件"
                  >
                    {profiles.map((p) => (
                      <option key={profileKey(p)} value={profileKey(p)}>
                        {profileOptionLabel(p)}
                      </option>
                    ))}
                  </CapsuleSelect>
                </div>

                {selectedProfile && (
                  <div className="eb-import-profile-chips">
                    <span className="eb-import-chip" data-ready={selectedProfile.hasBookmarks ? "true" : "false"}>
                      书签 {selectedProfile.bookmarkCount} 项
                    </span>
                    <span className="eb-import-chip" data-ready={selectedProfile.hasCookies ? "true" : "false"}>
                      {selectedProfile.hasCookies ? "包含站点登录态" : "无登录态文件"}
                    </span>
                    <span className="eb-import-chip" data-ready={selectedProfile.hasHistory ? "true" : "false"}>
                      {selectedProfile.hasHistory ? "包含浏览历史" : "无浏览历史"}
                    </span>
                  </div>
                )}
              </div>
            )}
          </div>

          {/* Import Options */}
          {selectedProfile && (
            <div className="eb-import-section">
              <span className="eb-import-field-label">选择要导入的内容</span>
              <div className="eb-import-options">
                <div className="eb-import-option" data-checked={importBookmarks ? "true" : "false"}>
                  <label className="eb-import-option-main">
                    <input
                      type="checkbox"
                      checked={importBookmarks}
                      disabled={importing || (!selectedProfile.hasBookmarks && !selectedProfile.hasTopSites)}
                      onChange={(e) => setImportBookmarks(e.target.checked)}
                    />
                    <span className="eb-import-option-copy">
                      <span className="eb-import-option-title">书签与常用网站</span>
                      <span className="eb-import-option-desc">
                        保留 Chrome 书签栏与文件夹层级（当前 {selectedProfile.bookmarkCount} 项），并自动开启轻量书签栏
                      </span>
                    </span>
                  </label>
                  {importBookmarks && (
                    <label className="eb-import-subcheck">
                      <input
                        type="checkbox"
                        checked={addToQuickSites}
                        disabled={importing}
                        onChange={(e) => setAddToQuickSites(e.target.checked)}
                      />
                      <span>同时将常访问站点补充到起始页「常用网站」（保留现有快捷方式）</span>
                    </label>
                  )}
                </div>

                <div className="eb-import-option" data-checked={importCookies ? "true" : "false"}>
                  <label className="eb-import-option-main">
                    <input
                      type="checkbox"
                      checked={importCookies}
                      disabled={importing || !selectedProfile.hasCookies}
                      onChange={(e) => setImportCookies(e.target.checked)}
                    />
                    <span className="eb-import-option-copy">
                      <span className="eb-import-option-title">站点登录态（Cookies）</span>
                      <span className="eb-import-option-desc">
                        导入后你与伙伴页签可直接复用登录状态；首次将弹出 1 次 macOS 钥匙串授权框
                      </span>
                    </span>
                  </label>
                  {importCookies && (
                    <div className="eb-import-scope-row" role="radiogroup" aria-label="登录态导入范围">
                      <button
                        type="button"
                        role="radio"
                        aria-checked={cookieScope === "all"}
                        className="eb-import-scope-pill"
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
                        className="eb-import-scope-pill"
                        data-active={cookieScope === "domains" ? "true" : undefined}
                        disabled={importing}
                        onClick={() => setCookieScope("domains")}
                      >
                        仅书签与常用站点域名
                      </button>
                    </div>
                  )}
                </div>

                <div className="eb-import-option" data-checked={importHistory ? "true" : "false"}>
                  <label className="eb-import-option-main">
                    <input
                      type="checkbox"
                      checked={importHistory}
                      disabled={importing || !selectedProfile.hasHistory}
                      onChange={(e) => setImportHistory(e.target.checked)}
                    />
                    <span className="eb-import-option-copy">
                      <span className="eb-import-option-title">浏览历史与地址栏联想</span>
                      <span className="eb-import-option-desc">
                        导入最近 2,000 条访问记录，输入网址或标题片段时即时补全
                      </span>
                    </span>
                  </label>
                </div>
              </div>
            </div>
          )}

          {importing && importCookies && (
            <div className="eb-import-progress-hint" role="status">
              正在读取配置并写入登录态。如系统弹出「钥匙串访问」授权提示，请点击允许或验证触控 ID。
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
