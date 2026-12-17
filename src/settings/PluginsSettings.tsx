import { invoke } from "@tauri-apps/api/core";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ChangeEvent,
  type DragEvent,
} from "react";
import type {
  ExternalConnectorPlatform,
  KeylinePluginImportPreview,
  KeylinePluginRecord,
  KeylinePluginSidecarStatus,
} from "../../packages/agent/protocol.ts";
import { Button, Modal, Switch, Tooltip } from "../../packages/ui/index.js";
import { arrayBufferToBase64 } from "../panels/MicroToolModals";
import {
  CalloutAlertIcon,
  formatExtensionBytes,
  KEYLINE_PLUGIN_PERMISSION_LABELS,
  makeExtensionMonogramSvg,
  ModalTitleWithClose,
  normalizeDisplayPermissions,
  sidecarTargetFromPluginRecord,
} from "../shared/connector-extension-ui";
import { SettingsHeading } from "./controls";
import {
  isSidecarQueued,
  isSidecarRunning,
  runtimeInstallManager,
} from "./runtime-install-manager";
import "../panels/plugin-surfaces.css";

function workspaceRpc<T>(method: string, args: Record<string, unknown> = {}) {
  return invoke<T>("agent_workspace_rpc", { method, args });
}

function errorText(err: unknown): string {
  if (typeof err === "string") return err;
  if (err && typeof err === "object" && "message" in err && typeof (err as { message?: unknown }).message === "string") {
    return (err as { message: string }).message;
  }
  return "操作失败，请稍后重试。";
}

function summarizeContributions(manifest: KeylinePluginRecord["manifest"]): string[] {
  const c = manifest.contributes;
  const tags: string[] = [];
  if (c.connectors?.length) tags.push(`外部连接器 ×${c.connectors.length}`);
  if (c.workspacePanels?.length) tags.push(`工作区面板 ×${c.workspacePanels.length}`);
  if (c.workspaceHooks?.length) tags.push(`Worktree 钩子 ×${c.workspaceHooks.length}`);
  if (c.executionBackends?.length) tags.push(`执行后端 ×${c.executionBackends.length}`);
  if (c.contextActions?.length) tags.push(`上下文接管 ×${c.contextActions.length}`);
  if (c.projectSettings?.length) tags.push(`项目设置 ×${c.projectSettings.length}`);
  if (c.statusBadges?.length) tags.push(`顶栏徽章 ×${c.statusBadges.length}`);
  if (c.agentTools?.length) tags.push(`伙伴工具 ×${c.agentTools.length}`);
  if (c.microTools?.length) tags.push(`小工具 ×${c.microTools.length}`);
  return tags;
}

function summarizePreviewContributions(summary: KeylinePluginImportPreview["contributionSummary"]): string[] {
  const tags: string[] = [];
  if (summary.connectors > 0) tags.push(`外部连接器 ×${summary.connectors}`);
  if (summary.workspacePanels > 0) tags.push(`工作区面板 ×${summary.workspacePanels}`);
  if (summary.workspaceHooks > 0) tags.push(`Worktree 钩子 ×${summary.workspaceHooks}`);
  if (summary.executionBackends > 0) tags.push(`执行后端 ×${summary.executionBackends}`);
  if (summary.contextActions > 0) tags.push(`上下文接管 ×${summary.contextActions}`);
  if (summary.projectSettings > 0) tags.push(`项目设置 ×${summary.projectSettings}`);
  if (summary.statusBadges > 0) tags.push(`顶栏徽章 ×${summary.statusBadges}`);
  if (summary.agentTools > 0) tags.push(`伙伴工具 ×${summary.agentTools}`);
  if (summary.microTools > 0) tags.push(`小工具 ×${summary.microTools}`);
  return tags;
}

function formatSidecarStatusLabel(
  sidecar: KeylinePluginSidecarStatus,
  installing: boolean,
  queued: boolean,
): { label: string; tone: "ok" | "warn" | undefined } {
  if (installing) {
    return { label: `正在安装 ${sidecar.command ?? "CLI"}…`, tone: undefined };
  }
  if (queued) {
    return { label: `排队安装 ${sidecar.command ?? "CLI"}…`, tone: undefined };
  }
  if (!sidecar.installed) {
    return { label: `未安装 ${sidecar.command ?? "CLI"}`, tone: "warn" };
  }
  if (sidecar.detached) {
    return { label: "后台守护就绪", tone: "ok" };
  }
  if (sidecar.running) {
    return { label: `后台运行中${sidecar.pid ? ` · PID ${sidecar.pid}` : ""}`, tone: "ok" };
  }
  if (sidecar.source === "managed") {
    return { label: "依赖已就绪（内置）", tone: "ok" };
  }
  if (sidecar.source === "host") {
    return { label: "依赖已就绪（本机）", tone: "ok" };
  }
  if (sidecar.source === "bundled") {
    return { label: "依赖已就绪（随包）", tone: "ok" };
  }
  return { label: "后台依赖就绪", tone: "ok" };
}

type CapabilityKind = "terminal" | "worktree" | "remote" | "connector";

const CAPABILITY_OVERVIEW: ReadonlyArray<{
  kind: CapabilityKind;
  title: string;
  badge: string;
  description: string;
}> = [
  {
    kind: "terminal",
    title: "原生交互终端",
    badge: "工作区面板",
    description: "在工作区底部嵌入分屏 PTY 终端，绑定当前 Worktree 与端口，一键接管后台任务与冲突现场。",
  },
  {
    kind: "worktree",
    title: "Worktree 环境与端口",
    badge: "环境钩子",
    description: "新建隔离工作树时自动同步 .env、零拷贝复用依赖，并分配互不冲突的本地服务端口。",
  },
  {
    kind: "remote",
    title: "容器与远程 SSH",
    badge: "执行后端",
    description: "按需接入 Docker、Apple Container 沙箱或远程 Linux / GPU 主机执行环境与端口预览。",
  },
  {
    kind: "connector",
    title: "外部连接器扩展",
    badge: "外部连接器",
    description: "扩展更多第三方 IM 与协作通道，支持受控托管后台服务，凭据仅加密写入系统钥匙串。",
  },
];

function CapabilityIcon({ kind }: { kind: CapabilityKind }) {
  switch (kind) {
    case "terminal":
      return (
        <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <rect x="2" y="2.8" width="12" height="10.4" rx="2.2" />
          <path d="m4.8 6.4 2 1.7-2 1.7" />
          <path d="M8.4 9.8h2.8" />
        </svg>
      );
    case "worktree":
      return (
        <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <circle cx="4.5" cy="4" r="1.5" />
          <circle cx="4.5" cy="12" r="1.5" />
          <circle cx="11.5" cy="6.5" r="1.5" />
          <path d="M4.5 5.5v5" />
          <path d="M4.5 9.8c0-2.1 2.2-3.3 5.5-3.3" />
        </svg>
      );
    case "remote":
      return (
        <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M8 2.2 13.2 5v6L8 13.8 2.8 11V5L8 2.2Z" />
          <path d="M2.8 5 8 7.8 13.2 5" />
          <path d="M8 7.8v6" />
        </svg>
      );
    case "connector":
      return (
        <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M6.3 9.7 9.7 6.3" />
          <path d="M7.1 4.7 8.5 3.3a2.6 2.6 0 0 1 3.7 3.7l-1.4 1.4" />
          <path d="M8.9 11.3 7.5 12.7a2.6 2.6 0 1 1-3.7-3.7l1.4-1.4" />
        </svg>
      );
  }
}

function PlugGlyph({ size = 20 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.55" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M7.5 3.2v3.1M12.5 3.2v3.1" />
      <path d="M4.8 6.3h10.4v3.8a5.2 5.2 0 0 1-10.4 0V6.3Z" />
      <path d="M10 15.3v2.3" />
    </svg>
  );
}

function PlusGlyph() {
  return (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" aria-hidden="true">
      <path d="M8 3.2v9.6M3.2 8h9.6" />
    </svg>
  );
}

function FolderGlyph() {
  return (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M2.2 4.3a1.3 1.3 0 0 1 1.3-1.3h2.8l1.3 1.5h4.9a1.3 1.3 0 0 1 1.3 1.3v5.9a1.3 1.3 0 0 1-1.3 1.3h-9a1.3 1.3 0 0 1-1.3-1.3V4.3Z" />
    </svg>
  );
}

function RefreshGlyph({ spinning }: { spinning?: boolean }) {
  return (
    <svg
      className={spinning ? "kplugin-spin" : undefined}
      width="13.5"
      height="13.5"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.55"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M13.2 8a5.2 5.2 0 1 1-1.3-3.4" />
      <path d="M13.2 3.1v2.6h-2.6" />
    </svg>
  );
}

export function PluginsSettings({
  onConnectPlatform,
  onOpenMarketplace,
}: {
  onConnectPlatform?: (platform: ExternalConnectorPlatform) => void;
  onOpenMarketplace?: () => void;
}) {
  const [plugins, setPlugins] = useState<KeylinePluginRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string>("");
  const [busySlug, setBusySlug] = useState<string | null>(null);
  const [draggingArchive, setDraggingArchive] = useState(false);
  const [pendingSource, setPendingSource] = useState<{ archiveBase64?: string; directoryPath?: string } | null>(null);
  const [importPreview, setImportPreview] = useState<KeylinePluginImportPreview | null>(null);
  const [installing, setInstalling] = useState(false);
  const [confirmUninstallPlugin, setConfirmUninstallPlugin] = useState<KeylinePluginRecord | null>(null);
  const [uninstallPurgeData, setUninstallPurgeData] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const dragDepthRef = useRef(0);
  const modalBackdropDownRef = useRef(false);
  const uninstallBackdropDownRef = useRef(false);

  const installSnapshot = useSyncExternalStore(
    runtimeInstallManager.subscribe,
    runtimeInstallManager.getSnapshot,
    runtimeInstallManager.getSnapshot,
  );
  const installCompletionSeqRef = useRef(installSnapshot.completionSeq);

  const showToast = useCallback((msg: string) => {
    setNotice(msg);
    window.setTimeout(() => {
      setNotice((curr) => (curr === msg ? "" : curr));
    }, 2600);
  }, []);

  const loadPlugins = useCallback(async (opts?: { silent?: boolean }) => {
    if (opts?.silent) {
      setRefreshing(true);
    } else {
      setLoading(true);
    }
    setError(null);
    try {
      const list = await workspaceRpc<KeylinePluginRecord[]>("plugins_list");
      setPlugins(Array.isArray(list) ? list : []);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    void loadPlugins();
  }, [loadPlugins]);

  useEffect(() => {
    if (installSnapshot.completionSeq === installCompletionSeqRef.current) return;
    installCompletionSeqRef.current = installSnapshot.completionSeq;
    if (installSnapshot.lastCompletedJob?.providerId?.startsWith("plugin-sidecar:")) {
      void loadPlugins({ silent: true });
    }
  }, [installSnapshot.completionSeq, installSnapshot.lastCompletedJob?.providerId, loadPlugins]);

  const inspectSource = useCallback(async (source: { archiveBase64?: string; directoryPath?: string }) => {
    setError(null);
    try {
      const preview = await workspaceRpc<KeylinePluginImportPreview>("plugin_inspect", source);
      setPendingSource(source);
      setImportPreview(preview);
    } catch (err) {
      setError(errorText(err));
    }
  }, []);

  const inspectArchiveFile = useCallback(async (file: File) => {
    const lower = file.name.toLowerCase();
    if (!lower.endsWith(".kplugin") && !lower.endsWith(".zip")) {
      setError(`不支持的文件格式「${file.name}」，请选择 .kplugin 或 .zip 插件包。`);
      return;
    }
    try {
      const buf = await file.arrayBuffer();
      const archiveBase64 = arrayBufferToBase64(buf);
      await inspectSource({ archiveBase64 });
    } catch (err) {
      setError(errorText(err));
    }
  }, [inspectSource]);

  const handleFileChange = useCallback(async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    await inspectArchiveFile(file);
  }, [inspectArchiveFile]);

  const handleDragEnter = useCallback((e: DragEvent<HTMLDivElement>) => {
    if (!e.dataTransfer.types.includes("Files")) return;
    e.preventDefault();
    dragDepthRef.current += 1;
    setDraggingArchive(true);
  }, []);

  const handleDragOver = useCallback((e: DragEvent<HTMLDivElement>) => {
    if (!e.dataTransfer.types.includes("Files")) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "copy";
  }, []);

  const handleDragLeave = useCallback((e: DragEvent<HTMLDivElement>) => {
    if (!e.dataTransfer.types.includes("Files")) return;
    e.preventDefault();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) {
      setDraggingArchive(false);
    }
  }, []);

  const handleDrop = useCallback((e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    dragDepthRef.current = 0;
    setDraggingArchive(false);
    const file = e.dataTransfer.files?.[0];
    if (file) {
      void inspectArchiveFile(file);
    }
  }, [inspectArchiveFile]);

  const handlePickPluginFolder = useCallback(async () => {
    setError(null);
    try {
      const dirPath = await invoke<string | null>("agent_sync_pick_folder", {
        title: "选择能力插件目录（含 manifest.json）",
      });
      if (!dirPath) return;
      await inspectSource({ directoryPath: dirPath });
    } catch (err) {
      setError(errorText(err));
    }
  }, [inspectSource]);

  const handleConfirmImport = useCallback(async () => {
    if (!pendingSource || installing) return;
    setInstalling(true);
    setError(null);
    try {
      const installed = await workspaceRpc<KeylinePluginRecord>("plugin_import", { ...pendingSource, enable: true });
      setImportPreview(null);
      setPendingSource(null);
      await loadPlugins({ silent: true });
      showToast(`已安装能力插件「${installed.manifest.name}」v${installed.manifest.version}`);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setInstalling(false);
    }
  }, [installing, loadPlugins, pendingSource, showToast]);

  const handleToggle = useCallback(async (slug: string, enabled: boolean) => {
    setBusySlug(slug);
    setError(null);
    try {
      await workspaceRpc("plugin_toggle", { slug, enabled });
      await loadPlugins({ silent: true });
      showToast(enabled ? "已启用能力插件" : "已停用能力插件");
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusySlug(null);
    }
  }, [loadPlugins, showToast]);

  const handleConfirmUninstall = useCallback(async () => {
    if (!confirmUninstallPlugin) return;
    const target = confirmUninstallPlugin;
    const purgeData = uninstallPurgeData;
    setConfirmUninstallPlugin(null);
    setUninstallPurgeData(false);
    setBusySlug(target.slug);
    setError(null);
    try {
      await workspaceRpc("plugin_uninstall", { slug: target.slug, purgeData });
      await loadPlugins({ silent: true });
      showToast(`已卸载能力插件「${target.manifest.name}」`);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusySlug(null);
    }
  }, [confirmUninstallPlugin, loadPlugins, showToast, uninstallPurgeData]);

  const handleCloseImportModal = useCallback(() => {
    if (installing) return;
    setImportPreview(null);
    setPendingSource(null);
  }, [installing]);

  const triggerPickArchive = useCallback(() => {
    fileRef.current?.click();
  }, []);

  const enabledCount = plugins.filter((p) => p.enabled).length;

  return (
    <section className="settings-page kplugin-settings-page" aria-labelledby="plugins-settings-heading">
      <SettingsHeading
        id="plugins-settings-heading"
        title="能力插件"
        description="按需安装 .kplugin 能力插件，扩展终端、Worktree 环境隔离、容器 / SSH 执行后端与外部连接器；未安装时本体保持零冗余。"
      />

      <input
        ref={fileRef}
        type="file"
        accept=".kplugin,.zip"
        style={{ display: "none" }}
        onChange={(e) => { void handleFileChange(e); }}
      />

      <p className="kplugin-page-lead">
        通过 <code>.kplugin</code> 按需扩展交互终端、Worktree 环境、容器 / SSH 后端与外部连接器，未安装时本体零冗余。
      </p>

      {notice && (
        <div className="kplugin-status-banner" data-tone="ok" role="status">
          <CalloutAlertIcon tone="ok" />
          <span>{notice}</span>
        </div>
      )}

      {error && (
        <div className="kplugin-status-banner" data-tone="error" role="alert">
          <CalloutAlertIcon tone="error" />
          <span className="kplugin-status-banner-copy">{error}</span>
          <button
            type="button"
            className="kplugin-status-banner-dismiss"
            aria-label="关闭错误提示"
            onClick={() => setError(null)}
          >
            关闭
          </button>
        </div>
      )}

      {/* Installed Plugins Section */}
      <div className="pp-set-section">
        <div className="pp-set-section-head pp-set-section-head-bar kplugin-section-bar">
          <div className="pp-set-section-title-group">
            <h3>已安装插件</h3>
            <span className="pp-set-count-tag">{plugins.length}</span>
            {plugins.length > 0 && (
              <span className="kplugin-section-sub">已启用 {enabledCount}</span>
            )}
          </div>
          <div className="kplugin-toolbar-actions">
            <Tooltip content="刷新列表" placement="down" renderAnchor={(props) => (
              <button
                {...props}
                type="button"
                className="kplugin-tool-icon-btn"
                aria-label="刷新插件列表"
                disabled={loading || refreshing}
                onClick={() => { void loadPlugins({ silent: plugins.length > 0 }); }}
              >
                <RefreshGlyph spinning={refreshing} />
              </button>
            )} />
            {plugins.length > 0 && (
              <>
                <button
                  type="button"
                  className="kplugin-tool-btn"
                  onClick={() => { void handlePickPluginFolder(); }}
                >
                  <FolderGlyph />
                  <span>从目录导入</span>
                </button>
                <button
                  type="button"
                  className="kplugin-tool-btn is-primary"
                  onClick={triggerPickArchive}
                >
                  <PlusGlyph />
                  <span>导入插件</span>
                </button>
              </>
            )}
          </div>
        </div>

        <div
          className="kplugin-drop-surface"
          data-dragging={draggingArchive ? "true" : undefined}
          onDragEnter={handleDragEnter}
          onDragOver={handleDragOver}
          onDragLeave={handleDragLeave}
          onDrop={handleDrop}
        >
          {loading ? (
            <div className="pp-set-card">
              <div className="pp-set-row">
                <span className="pp-set-desc" role="status">正在读取已安装的能力插件…</span>
              </div>
            </div>
          ) : plugins.length === 0 ? (
            <div className="pp-set-card kplugin-empty-card">
              <div className="kplugin-empty-icon" aria-hidden="true">
                <PlugGlyph size={20} />
              </div>
              <div className="kplugin-empty-copy">
                <div className="kplugin-empty-title">暂未安装能力插件</div>
                <p className="kplugin-empty-desc">
                  导入本机 <code>.kplugin</code> 插件包或本地开发目录即可按需启用，也可直接拖放到此处。
                </p>
              </div>
              <div className="kplugin-empty-actions">
                <button
                  type="button"
                  className="kplugin-empty-btn is-primary"
                  onClick={triggerPickArchive}
                >
                  <PlusGlyph />
                  <span>导入 .kplugin 包</span>
                </button>
                <button
                  type="button"
                  className="kplugin-empty-btn"
                  onClick={() => { void handlePickPluginFolder(); }}
                >
                  <FolderGlyph />
                  <span>从目录导入</span>
                </button>
              </div>
            </div>
          ) : (
            <div className="pp-set-card kplugin-list-card">
              {plugins.map((plugin) => {
                const tags = summarizeContributions(plugin.manifest);
                const busy = busySlug === plugin.slug;
                const sidecarTarget = sidecarTargetFromPluginRecord(plugin);
                const sidecarInstalling = isSidecarRunning(installSnapshot, plugin.slug);
                const sidecarQueued = isSidecarQueued(installSnapshot, plugin.slug);
                const sidecarBadge = plugin.sidecar?.configured
                  ? formatSidecarStatusLabel(plugin.sidecar, sidecarInstalling, sidecarQueued)
                  : null;
                const primaryConnectorPlatform = plugin.connectorPlatforms?.[0];
                const iconSrc = plugin.iconDataUrl || makeExtensionMonogramSvg(plugin.manifest.shortName || plugin.manifest.name);
                const hasError = Boolean(plugin.lastError || plugin.sidecar?.lastError);
                const liveState = !plugin.enabled
                  ? "offline"
                  : (hasError || (plugin.sidecar?.configured && !plugin.sidecar.installed))
                    ? "warn"
                    : "ready";

                return (
                  <div
                    key={plugin.slug}
                    className="kplugin-item"
                    data-disabled={!plugin.enabled ? "true" : undefined}
                  >
                    <div className="kplugin-item-top">
                      <div className="kplugin-item-lead">
                        <span className="kplugin-item-icon-wrap">
                          <img src={iconSrc} alt="" className="kplugin-item-icon" draggable={false} />
                          <span className="kplugin-status-dot" data-state={liveState} aria-hidden="true" />
                        </span>
                        <div className="kplugin-item-ident">
                          <div className="kplugin-item-head">
                            <span className="kplugin-item-name">{plugin.manifest.name}</span>
                            <span className="kplugin-item-ver">v{plugin.manifest.version}</span>
                            {plugin.checksumVerified ? (
                              <span className="kplugin-pill" data-tone="ok">已校验</span>
                            ) : (
                              <span className="kplugin-pill">本地开发</span>
                            )}
                            {plugin.manifest.riskLevel === "elevated" && (
                              <span className="kplugin-pill" data-tone="warn">高权限</span>
                            )}
                          </div>
                          {plugin.manifest.tagline && (
                            <p className="kplugin-item-tagline" title={plugin.manifest.tagline}>
                              {plugin.manifest.tagline}
                            </p>
                          )}
                        </div>
                      </div>

                      <div className="kplugin-item-trail">
                        <div className="kplugin-item-actions">
                          {sidecarInstalling || sidecarQueued ? (
                            <button
                              type="button"
                              className="kplugin-act-btn is-primary"
                              disabled={busy}
                              onClick={() => runtimeInstallManager.openModal()}
                            >
                              {sidecarInstalling ? "安装进度" : "排队中"}
                            </button>
                          ) : sidecarTarget && !plugin.sidecar?.installed ? (
                            <button
                              type="button"
                              className="kplugin-act-btn is-primary"
                              disabled={busy}
                              onClick={() => {
                                void runtimeInstallManager.startSidecarInstall(sidecarTarget, { openModal: true });
                              }}
                            >
                              安装 {sidecarTarget.command}
                            </button>
                          ) : null}
                          {plugin.enabled && primaryConnectorPlatform && onConnectPlatform && (
                            <button
                              type="button"
                              className="kplugin-act-btn is-primary"
                              disabled={busy}
                              onClick={() => onConnectPlatform(primaryConnectorPlatform)}
                            >
                              接入
                            </button>
                          )}
                          <button
                            type="button"
                            className="kplugin-act-btn is-danger"
                            disabled={busy}
                            onClick={() => {
                              setUninstallPurgeData(false);
                              setConfirmUninstallPlugin(plugin);
                            }}
                          >
                            卸载
                          </button>
                        </div>
                        <span className="kplugin-trail-sep" aria-hidden="true" />
                        <Switch
                          checked={plugin.enabled}
                          disabled={busy}
                          onChange={(e) => { void handleToggle(plugin.slug, e.target.checked); }}
                          aria-label={`切换插件 ${plugin.manifest.name}`}
                        />
                      </div>
                    </div>

                    <div className="kplugin-item-meta">
                      <span className="kplugin-chip is-mono">{plugin.slug}</span>
                      {tags.map((t) => (
                        <span key={t} className="kplugin-chip">{t}</span>
                      ))}
                      {plugin.connectorPlatforms?.length ? (
                        <span className="kplugin-chip">
                          {plugin.connectorEndpointCount ? `已接入 ${plugin.connectorEndpointCount} 个连接` : "尚未接入连接"}
                        </span>
                      ) : null}
                      {sidecarBadge && (
                        <span className="kplugin-chip" data-tone={sidecarBadge.tone}>
                          {sidecarBadge.label}
                        </span>
                      )}
                    </div>

                    {hasError && (
                      <div className="kplugin-item-error">
                        最近异常：{plugin.lastError || plugin.sidecar?.lastError}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}

          {draggingArchive && (
            <div className="kplugin-drop-overlay" aria-hidden="true">
              <span>松开以审查并导入 .kplugin 插件包</span>
            </div>
          )}
        </div>
      </div>

      {/* Capability overview when no plugins installed yet */}
      {!loading && plugins.length === 0 && (
        <div className="pp-set-section">
          <div className="pp-set-section-head pp-set-section-head-bar kplugin-section-bar">
            <div className="pp-set-section-title-group">
              <h3>可扩展能力</h3>
            </div>
            {onOpenMarketplace && (
              <div className="pp-set-inline-actions">
                <button
                  type="button"
                  className="pp-set-inline-btn"
                  onClick={onOpenMarketplace}
                >
                  前往模板广场浏览 →
                </button>
              </div>
            )}
          </div>
          <div className="kplugin-cap-grid">
            {CAPABILITY_OVERVIEW.map((item) => (
              <div key={item.kind} className="kplugin-cap-tile">
                <div className="kplugin-cap-tile-head">
                  <span className="kplugin-cap-icon" aria-hidden="true">
                    <CapabilityIcon kind={item.kind} />
                  </span>
                  <div className="kplugin-cap-titles">
                    <span className="kplugin-cap-title">{item.title}</span>
                    <span className="kplugin-cap-badge">{item.badge}</span>
                  </div>
                </div>
                <p className="kplugin-cap-desc">{item.description}</p>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Subtle marketplace link footer when plugins are already installed */}
      {!loading && plugins.length > 0 && onOpenMarketplace && (
        <div className="kplugin-footer-row">
          <span>支持将 <code>.kplugin</code> 拖拽到上方卡片升级，或前往广场发现更多官方与社区插件。</span>
          <button
            type="button"
            className="pp-set-inline-btn"
            onClick={onOpenMarketplace}
          >
            前往模板广场 →
          </button>
        </div>
      )}

      {/* Import / Upgrade .kplugin Review Modal */}
      <Modal
        open={Boolean(importPreview)}
        className="agent-form-modal kplugin-install-modal"
        onPointerDown={(event) => {
          modalBackdropDownRef.current = event.target === event.currentTarget;
        }}
        onClick={(event) => {
          if (modalBackdropDownRef.current && event.target === event.currentTarget) {
            handleCloseImportModal();
          }
          modalBackdropDownRef.current = false;
        }}
        onCancel={handleCloseImportModal}
        title={importPreview ? (
          <ModalTitleWithClose
            title={importPreview.isUpgrade ? `升级能力插件：${importPreview.name}` : `安装能力插件：${importPreview.name}`}
            onClose={handleCloseImportModal}
          />
        ) : ""}
        actions={importPreview ? (
          <>
            <Button
              variant="text"
              disabled={installing}
              onClick={handleCloseImportModal}
            >
              取消
            </Button>
            <Button
              variant="filled"
              disabled={installing}
              onClick={() => { void handleConfirmImport(); }}
            >
              {installing ? "正在安装…" : (importPreview.isUpgrade ? "确认升级并启用" : "授权并安装")}
            </Button>
          </>
        ) : undefined}
      >
        {importPreview && (() => {
          const displayPerms = normalizeDisplayPermissions(importPreview.permissions);
          const formatLabel = importPreview.format === "kplugin-zip-v1" ? "插件包 (.kplugin)" : "本地开发目录";
          const contribTags = summarizePreviewContributions(importPreview.contributionSummary);
          const iconSrc = importPreview.iconDataUrl || makeExtensionMonogramSvg(importPreview.shortName || importPreview.name);
          return (
            <div className="kplugin-review-body">
              <div className="kplugin-review-hero">
                <img
                  className="kplugin-review-icon"
                  src={iconSrc}
                  alt=""
                  draggable={false}
                />
                <div className="kplugin-review-head">
                  <div className="kplugin-review-title-row">
                    <span className="kplugin-review-title">{importPreview.name}</span>
                    <span className="kplugin-review-ver">
                      {importPreview.isUpgrade
                        ? `v${importPreview.existingVersion} → v${importPreview.version}`
                        : `v${importPreview.version}`}
                    </span>
                  </div>
                  <div className="kplugin-review-meta">
                    <span>{importPreview.slug}</span>
                    {importPreview.author && <span>· {importPreview.author}</span>}
                    <span>· {importPreview.fileCount} 个文件（{formatExtensionBytes(importPreview.totalBytes)}）</span>
                  </div>
                  <div className="kplugin-review-tags">
                    <span className="kplugin-review-tag">{formatLabel}</span>
                    <span className="kplugin-review-tag">{importPreview.category}</span>
                    {importPreview.checksumVerified && (
                      <span className="kplugin-review-tag" data-tone="ok">SHA-256 校验通过</span>
                    )}
                    {importPreview.riskLevel === "elevated" && (
                      <span className="kplugin-review-tag" data-tone="warn">高权限能力</span>
                    )}
                    {contribTags.map((tag) => (
                      <span key={tag} className="kplugin-review-tag">{tag}</span>
                    ))}
                  </div>
                </div>
              </div>

              <p className="kplugin-review-desc">{importPreview.tagline}</p>

              {importPreview.isUpgrade && (
                <div className="kplugin-callout" data-tone="info">
                  <div className="kplugin-callout-head">
                    <CalloutAlertIcon tone="info" />
                    <span>原地升级</span>
                  </div>
                  <div className="kplugin-callout-copy">
                    将从 v{importPreview.existingVersion} 升级到 v{importPreview.version}。仅更新插件代码包，既有配置、钥匙串凭据与隔离数据目录将完整保留。
                  </div>
                </div>
              )}

              {importPreview.riskNotice && (
                <div className="kplugin-callout" data-tone="warn">
                  <div className="kplugin-callout-head">
                    <CalloutAlertIcon tone="warn" />
                    <span>安全与风控提示</span>
                  </div>
                  <div className="kplugin-callout-copy">{importPreview.riskNotice}</div>
                </div>
              )}

              <div className="kplugin-review-section">
                <div className="kplugin-review-section-title">申请权限</div>
                <div className="kplugin-review-perms">
                  {displayPerms.map((perm) => {
                    const meta = KEYLINE_PLUGIN_PERMISSION_LABELS[perm];
                    return (
                      <span
                        key={perm}
                        className="kplugin-review-perm"
                        data-elevated={meta?.elevated || importPreview.elevatedPermissions.includes(perm) || undefined}
                      >
                        {meta?.label ?? perm}
                      </span>
                    );
                  })}
                </div>
              </div>

              {importPreview.supportsSidecar && importPreview.sidecarCommand && (
                <div className="kplugin-callout" data-tone="info">
                  <div className="kplugin-callout-head">
                    <CalloutAlertIcon tone="info" />
                    <span>托管后台服务（Sidecar）</span>
                  </div>
                  <div className="kplugin-callout-copy">
                    该插件声明了受控 Sidecar 后台服务{importPreview.sidecarDetached ? "（支持独立保活）" : ""}，按能力生命周期自动托管，不会开放任意 Shell。
                  </div>
                  <div className="kplugin-callout-code-row">
                    <span className="kplugin-review-section-title">声明命令：</span>
                    <code className="kplugin-code">{importPreview.sidecarCommand}</code>
                    {importPreview.sidecarInstallPackage && importPreview.sidecarInstallManager && (
                      <>
                        <span className="kplugin-review-section-title">· 支持一键安装：</span>
                        <code className="kplugin-code">
                          {importPreview.sidecarInstallManager} · {importPreview.sidecarInstallPackage}
                        </code>
                      </>
                    )}
                  </div>
                </div>
              )}

              <div className="kplugin-review-footnote">
                插件运行于独立子进程宿主，持久化数据隔离托管在 <code>plugins-data/{importPreview.slug}</code>，外部连接凭据仅加密写入系统钥匙串。
              </div>
            </div>
          );
        })()}
      </Modal>

      {/* Uninstall Confirmation Modal */}
      <Modal
        open={Boolean(confirmUninstallPlugin)}
        className="agent-form-modal kplugin-uninstall-modal"
        title={confirmUninstallPlugin ? (
          <ModalTitleWithClose
            title={`卸载「${confirmUninstallPlugin.manifest.name}」`}
            onClose={() => setConfirmUninstallPlugin(null)}
          />
        ) : "卸载能力插件"}
        onPointerDown={(event) => {
          uninstallBackdropDownRef.current = event.target === event.currentTarget;
        }}
        onClick={(event) => {
          if (uninstallBackdropDownRef.current && event.target === event.currentTarget) {
            setConfirmUninstallPlugin(null);
          }
          uninstallBackdropDownRef.current = false;
        }}
        onCancel={() => setConfirmUninstallPlugin(null)}
        actions={confirmUninstallPlugin ? (
          <>
            <Button variant="text" onClick={() => setConfirmUninstallPlugin(null)}>
              取消
            </Button>
            <Button
              variant="filled"
              data-destructive="true"
              onClick={() => { void handleConfirmUninstall(); }}
            >
              确认卸载
            </Button>
          </>
        ) : undefined}
      >
        {confirmUninstallPlugin && (
          <div className="kplugin-review-body">
            <p className="kplugin-review-desc">
              卸载后会立即停止「{confirmUninstallPlugin.manifest.name}」（<code>{confirmUninstallPlugin.slug}</code>）正在运行的插件进程与托管 Sidecar。
            </p>
            <label className="kplugin-delete-checkbox">
              <input
                type="checkbox"
                checked={uninstallPurgeData}
                onChange={(e) => setUninstallPurgeData(e.target.checked)}
              />
              <span>同时删除插件私有数据目录（<code>plugins-data/{confirmUninstallPlugin.slug}</code>）中的本地缓存与内置依赖</span>
            </label>
          </div>
        )}
      </Modal>
    </section>
  );
}
