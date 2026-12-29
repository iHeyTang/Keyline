import { invoke, isTauri } from "@tauri-apps/api/core";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
} from "react";
import { createPortal } from "react-dom";
import { Button, Tooltip } from "../../packages/ui/index.js";
import { canOpenArtifactExternally } from "./artifact-preview-model";
import {
  computePopoverPosition,
  extensionOpenAppsCacheKey,
  getNextMenuFocusIndex,
  normalizeOpenAppsResponse,
  openAppsCacheKey,
  resolvePrimaryActionMode,
  type FileOpenApp,
  type FileOpenAppsResult,
  type PopoverPosition,
  type WorkspaceOpenAppsHint,
} from "./file-open-menu-model";
import { useI18n } from "../shared/i18n";
import { fileManagerName, showInFileManagerLabel } from "../shared/platform-copy";

export type { FileOpenApp, FileOpenAppsResult, WorkspaceOpenAppsHint };

const OPEN_APPS_CACHE_TTL_MS = 60_000;
const OPEN_APPS_CACHE_MAX_ENTRIES = 64;

interface CachedOpenApps {
  fetchedAt: number;
  data: FileOpenAppsResult;
}

const openAppsCache = new Map<string, CachedOpenApps>();
const openAppsInflight = new Map<string, Promise<FileOpenAppsResult>>();

function getCachedOpenApps(key: string): FileOpenAppsResult | null {
  const entry = openAppsCache.get(key);
  if (!entry) return null;
  if (Date.now() - entry.fetchedAt > OPEN_APPS_CACHE_TTL_MS) {
    openAppsCache.delete(key);
    return null;
  }
  return entry.data;
}

function putCachedOpenApps(key: string, data: FileOpenAppsResult) {
  if (openAppsCache.size >= OPEN_APPS_CACHE_MAX_ENTRIES) {
    const oldest = openAppsCache.keys().next().value;
    if (oldest !== undefined) openAppsCache.delete(oldest);
  }
  openAppsCache.set(key, { fetchedAt: Date.now(), data });
}

export function fetchFileOpenApps(
  fileName: string,
  mimeType?: string | null,
  workspaceHint?: WorkspaceOpenAppsHint | null,
): Promise<FileOpenAppsResult> {
  if (!isTauri()) {
    return Promise.resolve({ apps: [], fileManagerIcon: null });
  }
  const key = openAppsCacheKey(fileName, mimeType, workspaceHint);
  const cached = getCachedOpenApps(key);
  if (cached) return Promise.resolve(cached);
  const pending = openAppsInflight.get(key);
  if (pending) return pending;

  const request = invoke<unknown>("agent_file_list_open_apps", {
    fileName,
    mimeType: mimeType ?? null,
    scope: workspaceHint?.scope ?? null,
    agentId: workspaceHint?.agentId ?? null,
    taskId: workspaceHint?.taskId ?? null,
    orgId: workspaceHint?.orgId ?? null,
    projectId: workspaceHint?.projectId ?? null,
    rootKey: workspaceHint?.rootKey ?? null,
    rootPath: workspaceHint?.rootPath ?? null,
    relativePath: workspaceHint?.relativePath ?? null,
  })
    .then((raw) => {
      const normalized = normalizeOpenAppsResponse(raw);
      putCachedOpenApps(key, normalized);
      if (!workspaceHint) {
        putCachedOpenApps(extensionOpenAppsCacheKey(fileName, mimeType), normalized);
      } else {
        const extKey = extensionOpenAppsCacheKey(fileName, mimeType);
        if (!getCachedOpenApps(extKey)) {
          putCachedOpenApps(extKey, normalized);
        }
      }
      return normalized;
    })
    .catch(() => ({ apps: [], fileManagerIcon: null }))
    .finally(() => {
      openAppsInflight.delete(key);
    });

  openAppsInflight.set(key, request);
  return request;
}

export function useFileOpenApps(options: {
  fileName: string;
  mimeType?: string | null;
  workspaceHint?: WorkspaceOpenAppsHint | null;
  enabled: boolean;
}) {
  const { fileName, mimeType, workspaceHint, enabled } = options;
  const cacheKey = useMemo(
    () => openAppsCacheKey(fileName, mimeType, workspaceHint),
    [
      fileName,
      mimeType,
      workspaceHint?.scope,
      workspaceHint?.agentId,
      workspaceHint?.taskId,
      workspaceHint?.orgId,
      workspaceHint?.projectId,
      workspaceHint?.rootKey,
      workspaceHint?.rootPath,
      workspaceHint?.relativePath,
    ],
  );
  const extFallbackKey = useMemo(
    () => extensionOpenAppsCacheKey(fileName, mimeType),
    [fileName, mimeType],
  );
  const warmData = getCachedOpenApps(cacheKey) ?? getCachedOpenApps(extFallbackKey);
  const [state, setState] = useState<{ key: string; data: FileOpenAppsResult | null }>(() => ({
    key: cacheKey,
    data: warmData,
  }));
  const [loadingKey, setLoadingKey] = useState<string | null>(null);

  useEffect(() => {
    const currentWarm = getCachedOpenApps(cacheKey) ?? getCachedOpenApps(extFallbackKey);
    setState({ key: cacheKey, data: currentWarm });
    if (!enabled || !isTauri()) {
      setLoadingKey(null);
      return;
    }
    const exactCached = getCachedOpenApps(cacheKey);
    if (exactCached) {
      setState({ key: cacheKey, data: exactCached });
      setLoadingKey(null);
      return;
    }
    let cancelled = false;
    setLoadingKey(cacheKey);
    void fetchFileOpenApps(fileName, mimeType, workspaceHint).then((res) => {
      if (cancelled) return;
      setState({ key: cacheKey, data: res });
      setLoadingKey((curr) => (curr === cacheKey ? null : curr));
    });
    return () => {
      cancelled = true;
    };
  }, [cacheKey, extFallbackKey, enabled, fileName, mimeType, workspaceHint]);

  const effectiveData = state.key === cacheKey ? state.data : warmData;
  return {
    apps: effectiveData?.apps ?? [],
    fileManagerIcon: effectiveData?.fileManagerIcon ?? null,
    loading: (loadingKey === cacheKey || (enabled && isTauri() && !effectiveData)) && !effectiveData,
  };
}

function ChevronDownGlyph() {
  return (
    <svg aria-hidden="true" width="12" height="12" viewBox="0 0 16 16" fill="none"
      stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round">
      <path d="M4.2 6.2 8 10l3.8-3.8" />
    </svg>
  );
}

function OpenExternalMiniGlyph() {
  return (
    <svg aria-hidden="true" width="14" height="14" viewBox="0 0 16 16" fill="none"
      stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
      <path d="M6.8 3.2H4a1.2 1.2 0 0 0-1.2 1.2V12A1.2 1.2 0 0 0 4 13.2h7.6a1.2 1.2 0 0 0 1.2-1.2V9.2" />
      <path d="M9.5 2.8h3.7v3.7M13.2 2.8 7.6 8.4" />
    </svg>
  );
}

function GenericAppGlyph() {
  return (
    <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none"
      stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round">
      <rect x="2.2" y="2.2" width="11.6" height="11.6" rx="3" />
      <path d="M5.5 8h5M8 5.5v5" />
    </svg>
  );
}

function RevealFolderGlyph() {
  return (
    <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none"
      stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round">
      <path d="M2.2 4.8A1.3 1.3 0 0 1 3.5 3.5h2.7l1.3 1.3h5a1.3 1.3 0 0 1 1.3 1.3v5.1a1.3 1.3 0 0 1-1.3 1.3h-9a1.3 1.3 0 0 1-1.3-1.3V4.8Z" />
    </svg>
  );
}

function DownloadCopyFolderGlyph() {
  return (
    <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none">
      <path
        d="M2.1 4.9c0-.88.72-1.6 1.6-1.6h2.45c.4 0 .79.16 1.08.44l.66.66c.18.18.43.28.69.28h3.72c.88 0 1.6.72 1.6 1.6v4.92c0 .88-.72 1.6-1.6 1.6H3.7c-.88 0-1.6-.72-1.6-1.6V4.9Z"
        fill="#69B3F8"
      />
      <path
        d="M2.1 6.45c0-.66.54-1.2 1.2-1.2h9.4c.66 0 1.2.54 1.2 1.2v4.75c0 .88-.72 1.6-1.6 1.6H3.7c-.88 0-1.6-.72-1.6-1.6V6.45Z"
        fill="#82C4FF"
      />
    </svg>
  );
}

function formatActionError(error: unknown, fallback: string): string {
  const message = typeof error === "string" ? error : error instanceof Error ? error.message : "";
  return message.trim() || fallback;
}

interface SharedOpenMenuPopoverProps {
  open: boolean;
  anchorEl: HTMLElement | null;
  fileName: string;
  canOpenExternally: boolean;
  apps: readonly FileOpenApp[];
  fileManagerIcon: string | null;
  loading: boolean;
  busy: boolean;
  preferUp?: boolean;
  initialFocus?: "first" | "last" | "container" | null;
  saveCopyLabel?: string;
  onClose: (restoreFocus?: boolean) => void;
  onOpenWithApp?: (app: FileOpenApp) => void;
  onRevealInFileManager?: () => void;
  onSaveCopy?: () => void;
}

function FileOpenMenuPopover({
  open,
  anchorEl,
  fileName,
  canOpenExternally,
  apps,
  fileManagerIcon,
  loading,
  busy,
  preferUp = true,
  initialFocus = "container",
  saveCopyLabel,
  onClose,
  onOpenWithApp,
  onRevealInFileManager,
  onSaveCopy,
}: SharedOpenMenuPopoverProps) {
  const { tr } = useI18n();
  const menuRef = useRef<HTMLDivElement | null>(null);
  const [pos, setPos] = useState<PopoverPosition | null>(null);
  const focusedOpenRef = useRef(false);

  const updatePosition = useCallback(() => {
    if (!open || !anchorEl || typeof window === "undefined") return;
    const anchorRect = anchorEl.getBoundingClientRect();
    const measured = menuRef.current?.getBoundingClientRect();
    const menuWidth = measured && measured.width > 0 ? measured.width : 220;
    const menuHeight = measured && measured.height > 0 ? measured.height : 220;
    setPos(
      computePopoverPosition(
        {
          top: anchorRect.top,
          bottom: anchorRect.bottom,
          left: anchorRect.left,
          right: anchorRect.right,
          width: anchorRect.width,
          height: anchorRect.height,
        },
        { width: menuWidth, height: menuHeight },
        { width: window.innerWidth, height: window.innerHeight },
        { preferUp },
      ),
    );
  }, [anchorEl, open, preferUp]);

  useLayoutEffect(() => {
    if (!open) {
      setPos(null);
      focusedOpenRef.current = false;
      return;
    }
    const el = menuRef.current as (HTMLDivElement & {
      showPopover?: () => void;
      hidePopover?: () => void;
    }) | null;
    if (el) {
      try {
        el.setAttribute("popover", "manual");
        if (typeof el.showPopover === "function" && !el.matches(":popover-open")) {
          el.showPopover();
        }
      } catch {
        // Fallback to standard portal stacking inside <dialog> or document.body.
      }
    }
    updatePosition();
    return () => {
      if (el && typeof el.hidePopover === "function") {
        try {
          if (el.matches(":popover-open")) el.hidePopover();
        } catch {
          // ignore
        }
      }
    };
  }, [open, updatePosition, apps.length, loading]);

  useEffect(() => {
    if (!open || !pos || loading || focusedOpenRef.current || !menuRef.current) return;
    focusedOpenRef.current = true;
    const items = Array.from(
      menuRef.current.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]:not(:disabled)'),
    );
    if (initialFocus === "first" && items.length > 0) {
      items[0]?.focus();
    } else if (initialFocus === "last" && items.length > 0) {
      items[items.length - 1]?.focus();
    } else if (initialFocus === "container") {
      menuRef.current.focus({ preventScroll: true });
    }
  }, [initialFocus, loading, open, pos]);

  useEffect(() => {
    if (!open) return;
    const handlePointerDown = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (menuRef.current?.contains(target) || anchorEl?.contains(target)) return;
      onClose(false);
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onClose(true);
      }
    };
    const handleScroll = (event: Event) => {
      const target = event.target as Node | null;
      if (target && menuRef.current?.contains(target)) return;
      onClose(false);
    };
    const handleResize = () => updatePosition();
    const handleBlur = () => onClose(false);

    document.addEventListener("mousedown", handlePointerDown, true);
    document.addEventListener("keydown", handleKeyDown, true);
    window.addEventListener("scroll", handleScroll, true);
    window.addEventListener("resize", handleResize);
    window.addEventListener("blur", handleBlur);
    return () => {
      document.removeEventListener("mousedown", handlePointerDown, true);
      document.removeEventListener("keydown", handleKeyDown, true);
      window.removeEventListener("scroll", handleScroll, true);
      window.removeEventListener("resize", handleResize);
      window.removeEventListener("blur", handleBlur);
    };
  }, [anchorEl, onClose, open, updatePosition]);

  const handleMenuKeyDown = useCallback((event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Tab") {
      onClose(false);
      return;
    }
    if (
      event.key !== "ArrowDown"
      && event.key !== "ArrowUp"
      && event.key !== "Home"
      && event.key !== "End"
    ) {
      return;
    }
    const items = menuRef.current
      ? Array.from(menuRef.current.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]:not(:disabled)'))
      : [];
    if (items.length === 0) return;
    event.preventDefault();
    const activeEl = document.activeElement as HTMLButtonElement | null;
    const currentIdx = activeEl ? items.indexOf(activeEl) : -1;
    const nextIdx = getNextMenuFocusIndex(currentIdx, event.key, items.length);
    items[nextIdx]?.focus();
  }, [onClose]);

  if (!open || typeof document === "undefined") return null;

  const showAppsSection = canOpenExternally && Boolean(onOpenWithApp);
  const showFileOpsSection = Boolean(onRevealInFileManager || onSaveCopy);
  const showSeparator = showAppsSection && showFileOpsSection;
  const portalTarget = anchorEl?.closest("dialog") ?? document.body;

  return createPortal(
    <div
      ref={menuRef}
      role="menu"
      tabIndex={-1}
      className="agent-open-menu"
      data-placement={pos?.placement ?? (preferUp ? "up" : "down")}
      aria-label={tr("{name} 打开方式与操作", "Open {name} with and actions", { name: fileName })}
      style={{
        top: `${pos?.top ?? -9999}px`,
        left: `${pos?.left ?? -9999}px`,
        maxHeight: pos ? `${pos.maxHeight}px` : undefined,
        visibility: pos ? "visible" : "hidden",
      }}
      onClick={(event) => event.stopPropagation()}
      onKeyDown={handleMenuKeyDown}
    >
      {showAppsSection && (
        <div className="agent-open-menu-group" role="group" aria-label={tr("可用软件", "Compatible apps")}>
          {loading ? (
            <div className="agent-open-menu-status" role="status">
              {tr("正在识别可用软件…", "Finding apps…")}
            </div>
          ) : apps.length > 0 ? (
            apps.map((app) => (
              <button
                key={app.id}
                type="button"
                role="menuitem"
                className="agent-open-menu-item"
                disabled={busy}
                title={app.isDefault ? tr("{name}（默认）", "{name} (Default)", { name: app.name }) : app.name}
                onClick={() => {
                  onClose(false);
                  onOpenWithApp?.(app);
                }}
              >
                <span className="agent-open-menu-icon" aria-hidden="true">
                  {app.icon ? (
                    <img
                      className="agent-open-menu-app-icon"
                      src={app.icon}
                      alt=""
                      draggable={false}
                    />
                  ) : (
                    <GenericAppGlyph />
                  )}
                </span>
                <span className="agent-open-menu-label">{app.name}</span>
              </button>
            ))
          ) : (
            <div className="agent-open-menu-status">
              {tr("未识别到可打开此文件的软件", "No compatible apps found")}
            </div>
          )}
        </div>
      )}

      {showSeparator && <div className="agent-open-menu-sep" role="separator" />}

      {showFileOpsSection && (
        <div className="agent-open-menu-group" role="group" aria-label={tr("文件操作", "File actions")}>
          {onRevealInFileManager && (
            <button
              type="button"
              role="menuitem"
              className="agent-open-menu-item"
              disabled={busy}
              onClick={() => {
                onClose(false);
                onRevealInFileManager();
              }}
            >
              <span className="agent-open-menu-icon" aria-hidden="true">
                {fileManagerIcon ? (
                  <img
                    className="agent-open-menu-app-icon"
                    src={fileManagerIcon}
                    alt=""
                    draggable={false}
                  />
                ) : (
                  <RevealFolderGlyph />
                )}
              </span>
              <span className="agent-open-menu-label">{showInFileManagerLabel()}</span>
            </button>
          )}
          {onSaveCopy && (
            <button
              type="button"
              role="menuitem"
              className="agent-open-menu-item"
              disabled={busy}
              onClick={() => {
                onClose(false);
                onSaveCopy();
              }}
            >
              <span className="agent-open-menu-icon" aria-hidden="true">
                <DownloadCopyFolderGlyph />
              </span>
              <span className="agent-open-menu-label">
                {saveCopyLabel ?? tr("下载副本", "Download Copy")}
              </span>
            </button>
          )}
        </div>
      )}
    </div>,
    portalTarget,
  );
}

export interface FileOpenSplitButtonProps {
  fileName: string;
  mimeType?: string | null;
  size?: "default" | "compact";
  preferUp?: boolean;
  workspaceHint?: WorkspaceOpenAppsHint | null;
  saveCopyLabel?: string;
  onOpenDefault?: () => Promise<void>;
  onOpenWithApp?: (app: FileOpenApp) => Promise<void>;
  onPreviewFallback?: () => void;
  onRevealInFileManager?: () => Promise<void>;
  onSaveCopy?: () => Promise<void>;
  onError?: (message: string) => void;
}

export function FileOpenSplitButton({
  fileName,
  mimeType,
  size = "default",
  preferUp = true,
  workspaceHint,
  saveCopyLabel,
  onOpenDefault,
  onOpenWithApp,
  onPreviewFallback,
  onRevealInFileManager,
  onSaveCopy,
  onError,
}: FileOpenSplitButtonProps) {
  const { tr } = useI18n();
  const groupRef = useRef<HTMLDivElement | null>(null);
  const toggleRef = useRef<HTMLButtonElement | null>(null);
  const [open, setOpen] = useState(false);
  const [menuFocus, setMenuFocus] = useState<"first" | "last" | "container">("container");
  const [busy, setBusy] = useState(false);
  const [localError, setLocalError] = useState("");

  const desktop = isTauri();
  const canOpenExternally = canOpenArtifactExternally(fileName);
  const primaryMode = resolvePrimaryActionMode({
    canOpenExternally,
    isDesktop: desktop,
    hasOpenDefault: Boolean(onOpenDefault),
    hasPreviewFallback: Boolean(onPreviewFallback),
    hasSaveCopy: Boolean(onSaveCopy),
  });

  const { apps, fileManagerIcon, loading } = useFileOpenApps({
    fileName,
    mimeType,
    workspaceHint,
    enabled: open && desktop,
  });

  const reportError = useCallback((msg: string) => {
    setLocalError(msg);
    onError?.(msg);
  }, [onError]);

  const clearError = useCallback(() => {
    setLocalError("");
    onError?.("");
  }, [onError]);

  const closeMenu = useCallback((restoreFocus = false) => {
    setOpen(false);
    if (restoreFocus) {
      requestAnimationFrame(() => toggleRef.current?.focus());
    }
  }, []);

  const warmApps = useCallback(() => {
    if (!desktop || !canOpenExternally) return;
    void fetchFileOpenApps(fileName, mimeType, workspaceHint);
  }, [canOpenExternally, desktop, fileName, mimeType, workspaceHint]);

  const runAsync = useCallback(async (action: () => Promise<void>, fallbackMsg: string) => {
    if (busy) return;
    clearError();
    setBusy(true);
    try {
      await action();
    } catch (failure) {
      reportError(formatActionError(failure, fallbackMsg));
    } finally {
      setBusy(false);
    }
  }, [busy, clearError, reportError]);

  const handlePrimaryClick = useCallback((event: ReactMouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    if (primaryMode === "system" && onOpenDefault) {
      void runAsync(onOpenDefault, tr("无法用系统应用打开该文件。", "Unable to open this file with a system app."));
      return;
    }
    if (primaryMode === "preview" && onPreviewFallback) {
      clearError();
      onPreviewFallback();
      return;
    }
    if (onSaveCopy) {
      void runAsync(onSaveCopy, tr("保存失败，请再试一次。", "Failed to save. Please try again."));
    }
  }, [clearError, onOpenDefault, onPreviewFallback, onSaveCopy, primaryMode, runAsync, tr]);

  const handleToggleClick = useCallback((event: ReactMouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    clearError();
    setMenuFocus(event.detail === 0 ? "first" : "container");
    setOpen((prev) => !prev);
  }, [clearError]);

  const handleToggleKeyDown = useCallback((event: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      event.stopPropagation();
      clearError();
      setMenuFocus(event.key === "ArrowUp" ? "last" : "first");
      setOpen(true);
    }
  }, [clearError]);

  const handleSelectApp = useCallback((app: FileOpenApp) => {
    if (!onOpenWithApp) return;
    void runAsync(
      () => onOpenWithApp(app),
      tr("无法使用「{app}」打开该文件。", 'Unable to open this file with "{app}".', { app: app.name }),
    );
  }, [onOpenWithApp, runAsync, tr]);

  const handleReveal = useCallback(() => {
    if (!onRevealInFileManager) return;
    void runAsync(
      onRevealInFileManager,
      tr("无法在{fm}中显示该文件。", "Unable to reveal this file in {fm}.", { fm: fileManagerName() }),
    );
  }, [onRevealInFileManager, runAsync, tr]);

  const handleSave = useCallback(() => {
    if (!onSaveCopy) return;
    void runAsync(
      onSaveCopy,
      tr("保存失败，请再试一次。", "Failed to save. Please try again."),
    );
  }, [onSaveCopy, runAsync, tr]);

  const primaryLabel = primaryMode === "save"
    ? tr("保存", "Save")
    : tr("打开", "Open");
  const primaryAriaLabel = primaryMode === "system"
    ? tr("打开 {name}", "Open {name}", { name: fileName })
    : primaryMode === "preview"
      ? tr("预览 {name}", "Preview {name}", { name: fileName })
      : tr("保存 {name}", "Save {name}", { name: fileName });

  return (
    <>
      <div
        ref={groupRef}
        className="agent-open-split"
        data-size={size}
        data-open={open || undefined}
        onClick={(event) => event.stopPropagation()}
      >
        <button
          type="button"
          className="agent-open-split-main"
          aria-label={primaryAriaLabel}
          disabled={busy}
          onClick={handlePrimaryClick}
        >
          {primaryLabel}
        </button>
        <button
          ref={toggleRef}
          type="button"
          className="agent-open-split-toggle"
          aria-haspopup="menu"
          aria-expanded={open}
          aria-label={tr("{name} 更多打开方式与操作", "Open {name} with and more actions", { name: fileName })}
          disabled={busy}
          onMouseEnter={warmApps}
          onFocus={warmApps}
          onKeyDown={handleToggleKeyDown}
          onClick={handleToggleClick}
        >
          <ChevronDownGlyph />
        </button>
      </div>
      <FileOpenMenuPopover
        open={open}
        anchorEl={groupRef.current}
        fileName={fileName}
        canOpenExternally={canOpenExternally}
        apps={apps}
        fileManagerIcon={fileManagerIcon}
        loading={loading}
        busy={busy}
        preferUp={preferUp}
        initialFocus={menuFocus}
        saveCopyLabel={saveCopyLabel}
        onClose={closeMenu}
        onOpenWithApp={onOpenWithApp ? handleSelectApp : undefined}
        onRevealInFileManager={onRevealInFileManager ? handleReveal : undefined}
        onSaveCopy={onSaveCopy ? handleSave : undefined}
      />
      {!onError && localError && (
        <p className="agent-file-save-error keyline-error-text" role="alert">{localError}</p>
      )}
    </>
  );
}

export function FileOpenMenuTrigger({
  fileName,
  mimeType,
  tooltipPlacement = "up",
  preferUp = true,
  workspaceHint,
  saveCopyLabel,
  onOpenWithApp,
  onRevealInFileManager,
  onSaveCopy,
  onError,
}: {
  fileName: string;
  mimeType?: string | null;
  tooltipPlacement?: "up" | "down";
  preferUp?: boolean;
  workspaceHint?: WorkspaceOpenAppsHint | null;
  saveCopyLabel?: string;
  onOpenWithApp?: (app: FileOpenApp) => Promise<void>;
  onRevealInFileManager?: () => Promise<void>;
  onSaveCopy?: () => Promise<void>;
  onError?: (message: string) => void;
}) {
  const { tr } = useI18n();
  const anchorRef = useRef<HTMLSpanElement | null>(null);
  const triggerBtnRef = useRef<HTMLButtonElement | null>(null);
  const [open, setOpen] = useState(false);
  const [menuFocus, setMenuFocus] = useState<"first" | "last" | "container">("container");
  const [busy, setBusy] = useState(false);

  const desktop = isTauri();
  const canOpenExternally = canOpenArtifactExternally(fileName);
  const { apps, fileManagerIcon, loading } = useFileOpenApps({
    fileName,
    mimeType,
    workspaceHint,
    enabled: open && desktop,
  });

  const warmApps = useCallback(() => {
    if (!desktop || !canOpenExternally) return;
    void fetchFileOpenApps(fileName, mimeType, workspaceHint);
  }, [canOpenExternally, desktop, fileName, mimeType, workspaceHint]);

  const closeMenu = useCallback((restoreFocus = false) => {
    setOpen(false);
    if (restoreFocus) {
      requestAnimationFrame(() => triggerBtnRef.current?.focus());
    }
  }, []);

  const runAsync = useCallback(async (action: () => Promise<void>, fallbackMsg: string) => {
    if (busy) return;
    onError?.("");
    setBusy(true);
    try {
      await action();
    } catch (failure) {
      onError?.(formatActionError(failure, fallbackMsg));
    } finally {
      setBusy(false);
    }
  }, [busy, onError]);

  const handleSelectApp = useCallback((app: FileOpenApp) => {
    if (!onOpenWithApp) return;
    void runAsync(
      () => onOpenWithApp(app),
      tr("无法使用「{app}」打开该文件。", 'Unable to open this file with "{app}".', { app: app.name }),
    );
  }, [onOpenWithApp, runAsync, tr]);

  const handleReveal = useCallback(() => {
    if (!onRevealInFileManager) return;
    void runAsync(
      onRevealInFileManager,
      tr("无法在{fm}中显示该文件。", "Unable to reveal this file in {fm}.", { fm: fileManagerName() }),
    );
  }, [onRevealInFileManager, runAsync, tr]);

  const handleSave = useCallback(() => {
    if (!onSaveCopy) return;
    void runAsync(
      onSaveCopy,
      tr("保存失败，请再试一次。", "Failed to save. Please try again."),
    );
  }, [onSaveCopy, runAsync, tr]);

  if (!desktop) return null;

  return (
    <span ref={anchorRef} className="agent-open-trigger-wrap" onClick={(event) => event.stopPropagation()}>
      <Tooltip
        content={tr("打开方式与操作", "Open with & actions")}
        placement={tooltipPlacement}
        renderAnchor={(props) => (
          <Button
            {...props}
            ref={(node: HTMLButtonElement | null) => {
              triggerBtnRef.current = node;
              const anchorPropRef = (props as { ref?: ((el: HTMLButtonElement | null) => void) | { current: HTMLButtonElement | null } }).ref;
              if (typeof anchorPropRef === "function") anchorPropRef(node);
              else if (anchorPropRef && "current" in anchorPropRef) anchorPropRef.current = node;
            }}
            iconOnly
            variant="text"
            aria-haspopup="menu"
            aria-expanded={open}
            aria-label={tr("{name} 打开方式与操作", "Open {name} with and actions", { name: fileName })}
            disabled={busy}
            onMouseEnter={warmApps}
            onFocus={warmApps}
            onKeyDown={(event) => {
              if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                event.preventDefault();
                event.stopPropagation();
                setMenuFocus(event.key === "ArrowUp" ? "last" : "first");
                setOpen(true);
              }
            }}
            onClick={(event) => {
              event.stopPropagation();
              setMenuFocus(event.detail === 0 ? "first" : "container");
              setOpen((prev) => !prev);
            }}
          >
            <OpenExternalMiniGlyph />
          </Button>
        )}
      />
      <FileOpenMenuPopover
        open={open}
        anchorEl={anchorRef.current}
        fileName={fileName}
        canOpenExternally={canOpenExternally}
        apps={apps}
        fileManagerIcon={fileManagerIcon}
        loading={loading}
        busy={busy}
        preferUp={preferUp}
        initialFocus={menuFocus}
        saveCopyLabel={saveCopyLabel}
        onClose={closeMenu}
        onOpenWithApp={onOpenWithApp ? handleSelectApp : undefined}
        onRevealInFileManager={onRevealInFileManager ? handleReveal : undefined}
        onSaveCopy={onSaveCopy ? handleSave : undefined}
      />
    </span>
  );
}
