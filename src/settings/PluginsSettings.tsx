import { invoke } from "@tauri-apps/api/core";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type ChangeEvent } from "react";
import type {
  ExternalConnectorPlatform,
  KeylinePluginImportPreview,
  KeylinePluginRecord,
  KeylinePluginSidecarStatus,
} from "../../packages/agent/protocol.ts";
import { Button, Modal, Switch } from "../../packages/ui/index.js";
import { arrayBufferToBase64 } from "../panels/MicroToolModals";
import {
  CalloutAlertIcon,
  formatExtensionBytes,
  KEYLINE_PLUGIN_PERMISSION_LABELS,
  makeExtensionMonogramSvg,
  normalizeDisplayPermissions,
  sidecarTargetFromPluginRecord,
} from "../shared/connector-extension-ui";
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
  if (c.microTools?.length) tags.push(`微工具 ×${c.microTools.length}`);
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
  if (summary.microTools > 0) tags.push(`微工具 ×${summary.microTools}`);
  return tags;
}

function formatSidecarStatusLabel(
  sidecar: KeylinePluginSidecarStatus,
  installing: boolean,
  queued: boolean,
): { label: string; tone: "ok" | "warn" | undefined } {
  if (installing) {
    return { label: `Sidecar: 正在安装 ${sidecar.command ?? "CLI"}…`, tone: undefined };
  }
  if (queued) {
    return { label: `Sidecar: 等待安装 ${sidecar.command ?? "CLI"}…`, tone: undefined };
  }
  if (!sidecar.installed) {
    return { label: `Sidecar: 未安装 ${sidecar.command ?? "CLI"}`, tone: "warn" };
  }
  if (sidecar.detached) {
    return { label: "Sidecar: 独立保活就绪", tone: "ok" };
  }
  if (sidecar.running) {
    return { label: `Sidecar: 运行中${sidecar.pid ? ` (PID ${sidecar.pid})` : ""}`, tone: "ok" };
  }
  if (sidecar.source === "managed") {
    return { label: "Sidecar: 已就绪（内置安装）", tone: "ok" };
  }
  if (sidecar.source === "host") {
    return { label: "Sidecar: 已就绪（本机安装）", tone: "ok" };
  }
  if (sidecar.source === "bundled") {
    return { label: "Sidecar: 已就绪（插件内置）", tone: "ok" };
  }
  return { label: "Sidecar: 已就绪", tone: "ok" };
}

export function PluginsSettings({
  onConnectPlatform,
}: {
  onConnectPlatform?: (platform: ExternalConnectorPlatform) => void;
}) {
  const [plugins, setPlugins] = useState<KeylinePluginRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string>("");
  const [busySlug, setBusySlug] = useState<string | null>(null);
  const [pendingSource, setPendingSource] = useState<{ archiveBase64?: string; directoryPath?: string } | null>(null);
  const [importPreview, setImportPreview] = useState<KeylinePluginImportPreview | null>(null);
  const [installing, setInstalling] = useState(false);
  const [confirmUninstallPlugin, setConfirmUninstallPlugin] = useState<KeylinePluginRecord | null>(null);
  const [uninstallPurgeData, setUninstallPurgeData] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);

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
    }, 2400);
  }, []);

  const loadPlugins = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const list = await workspaceRpc<KeylinePluginRecord[]>("plugins_list");
      setPlugins(Array.isArray(list) ? list : []);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadPlugins();
  }, [loadPlugins]);

  useEffect(() => {
    if (installSnapshot.completionSeq === installCompletionSeqRef.current) return;
    installCompletionSeqRef.current = installSnapshot.completionSeq;
    if (installSnapshot.lastCompletedJob?.providerId?.startsWith("plugin-sidecar:")) {
      void loadPlugins();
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

  const handleFileChange = useCallback(async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    try {
      const buf = await file.arrayBuffer();
      const archiveBase64 = arrayBufferToBase64(buf);
      await inspectSource({ archiveBase64 });
    } catch (err) {
      setError(errorText(err));
    }
  }, [inspectSource]);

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
      await loadPlugins();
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
      await loadPlugins();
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
      await loadPlugins();
      showToast(`已卸载能力插件「${target.manifest.name}」`);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusySlug(null);
    }
  }, [confirmUninstallPlugin, loadPlugins, showToast, uninstallPurgeData]);

  return (
    <section className="settings-page">
      <div className="kl-plugins-head">
        <div>
          <h2>能力插件（Keyline Plugin）</h2>
          <p className="settings-note">
            通过统一 <code>.klplugin</code> 能力贡献模型按需扩展终端、Worktree 环境与端口隔离、容器 / SSH 执行后端及外部连接器；未安装时本体保持零冗余。
          </p>
        </div>
        <div className="kl-plugins-actions">
          <input
            ref={fileRef}
            type="file"
            accept=".klplugin,.zip"
            style={{ display: "none" }}
            onChange={(e) => { void handleFileChange(e); }}
          />
          <Button variant="filled" size="small" onClick={() => fileRef.current?.click()}>
            + 导入 .klplugin 包
          </Button>
          <Button variant="glass" size="small" onClick={() => { void handlePickPluginFolder(); }}>
            从目录导入
          </Button>
          <Button variant="text" size="small" onClick={() => { void loadPlugins(); }}>
            刷新
          </Button>
        </div>
      </div>

      {notice && (
        <p className="settings-note" role="status" style={{ color: "#16a34a", marginBottom: 10 }}>
          {notice}
        </p>
      )}

      {error && (
        <p className="settings-note" role="alert" style={{ color: "#dc2626", marginBottom: 10 }}>
          {error}
        </p>
      )}

      {loading ? (
        <p className="settings-note" role="status">正在读取已安装的能力插件…</p>
      ) : plugins.length === 0 ? (
        <div className="kl-plugin-card">
          <strong>暂未安装能力插件</strong>
          <p className="settings-note" style={{ margin: 0 }}>
            可点击右上角导入 <code>keyline-worktree-env.klplugin</code>、<code>keyline-terminal.klplugin</code>、<code>keyline-remote-workspace.klplugin</code> 或 <code>agent-wechat.klplugin</code>，或从模板广场安装官方能力插件。
          </p>
        </div>
      ) : (
        <div className="kl-plugin-card-list">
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
            return (
              <div key={plugin.slug} className="kl-plugin-card">
                <div className="kl-plugin-card-top">
                  <div className="kl-plugin-card-ident">
                    <img src={iconSrc} alt="" className="kl-plugin-card-icon" draggable={false} />
                    <div>
                      <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                        <strong>{plugin.manifest.name}</strong>
                        <span className="kl-plugin-tag">v{plugin.manifest.version}</span>
                        {plugin.checksumVerified ? (
                          <span className="kl-plugin-tag" data-tone="ok">SHA-256 已校验</span>
                        ) : (
                          <span className="kl-plugin-tag">本地开发包</span>
                        )}
                        {plugin.manifest.riskLevel === "elevated" && (
                          <span className="kl-plugin-tag" data-tone="warn">高权限能力</span>
                        )}
                      </div>
                      <p className="settings-note" style={{ margin: "2px 0 0" }}>
                        {plugin.manifest.tagline}
                      </p>
                    </div>
                  </div>
                  <div style={{ display: "flex", alignItems: "center", gap: 8, flexShrink: 0 }}>
                    {sidecarInstalling || sidecarQueued ? (
                      <Button
                        size="small"
                        variant="glass"
                        disabled={busy}
                        onClick={() => runtimeInstallManager.openModal()}
                      >
                        {sidecarInstalling ? "查看安装进度" : "排队安装中"}
                      </Button>
                    ) : sidecarTarget && !plugin.sidecar?.installed ? (
                      <Button
                        size="small"
                        variant="glass"
                        disabled={busy}
                        onClick={() => {
                          void runtimeInstallManager.startSidecarInstall(sidecarTarget, { openModal: true });
                        }}
                      >
                        一键安装 {sidecarTarget.command}
                      </Button>
                    ) : null}
                    {plugin.enabled && primaryConnectorPlatform && onConnectPlatform && (
                      <Button
                        size="small"
                        variant="glass"
                        disabled={busy}
                        onClick={() => onConnectPlatform(primaryConnectorPlatform)}
                      >
                        接入
                      </Button>
                    )}
                    <Button
                      variant="text"
                      size="small"
                      disabled={busy}
                      onClick={() => {
                        setUninstallPurgeData(false);
                        setConfirmUninstallPlugin(plugin);
                      }}
                    >
                      卸载
                    </Button>
                    <Switch
                      checked={plugin.enabled}
                      disabled={busy}
                      onChange={(e) => { void handleToggle(plugin.slug, e.target.checked); }}
                      aria-label={`切换插件 ${plugin.manifest.name}`}
                    />
                  </div>
                </div>

                <div className="kl-plugin-tags">
                  <span className="kl-plugin-tag">{plugin.slug}</span>
                  {tags.map((t) => (
                    <span key={t} className="kl-plugin-tag">{t}</span>
                  ))}
                  {plugin.connectorPlatforms?.length ? (
                    <span className="kl-plugin-tag">
                      {plugin.connectorPlatforms.join(" / ")} · {plugin.connectorEndpointCount ?? 0} 个连接
                    </span>
                  ) : null}
                  {sidecarBadge && (
                    <span className="kl-plugin-tag" data-tone={sidecarBadge.tone}>
                      {sidecarBadge.label}
                    </span>
                  )}
                </div>

                {(plugin.lastError || plugin.sidecar?.lastError) && (
                  <p className="settings-note" style={{ color: "#ea580c", margin: 0 }}>
                    最近错误：{plugin.lastError || plugin.sidecar?.lastError}
                  </p>
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* Import / Upgrade .klplugin Review Modal */}
      <Modal
        open={Boolean(importPreview)}
        className="agent-form-modal klplugin-install-modal"
        onCancel={() => {
          if (!installing) {
            setImportPreview(null);
            setPendingSource(null);
          }
        }}
        title={importPreview?.isUpgrade ? `升级能力插件：${importPreview.name}` : `安装能力插件：${importPreview?.name ?? ""}`}
        actions={importPreview ? (
          <div className="klplugin-modal-actions">
            <Button
              variant="text"
              disabled={installing}
              onClick={() => { setImportPreview(null); setPendingSource(null); }}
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
          </div>
        ) : undefined}
      >
        {importPreview && (() => {
          const displayPerms = normalizeDisplayPermissions(importPreview.permissions);
          const formatLabel = importPreview.format === "klplugin-zip-v1" ? "插件包 (.klplugin)" : "本地开发目录";
          const contribTags = summarizePreviewContributions(importPreview.contributionSummary);
          const iconSrc = importPreview.iconDataUrl || makeExtensionMonogramSvg(importPreview.shortName || importPreview.name);
          return (
            <div className="klplugin-review-body">
              <div className="klplugin-review-hero">
                <img
                  className="klplugin-review-icon"
                  src={iconSrc}
                  alt=""
                  draggable={false}
                />
                <div className="klplugin-review-head">
                  <div className="klplugin-review-title-row">
                    <span className="klplugin-review-title">{importPreview.name}</span>
                    <span className="klplugin-review-ver">
                      {importPreview.isUpgrade
                        ? `v${importPreview.existingVersion} → v${importPreview.version}`
                        : `v${importPreview.version}`}
                    </span>
                  </div>
                  <div className="klplugin-review-meta">
                    <span>{importPreview.slug}</span>
                    {importPreview.author && <span>· {importPreview.author}</span>}
                    <span>· {importPreview.fileCount} 个文件（{formatExtensionBytes(importPreview.totalBytes)}）</span>
                  </div>
                  <div className="klplugin-review-tags">
                    <span className="klplugin-review-tag">{formatLabel}</span>
                    <span className="klplugin-review-tag">{importPreview.category}</span>
                    {importPreview.checksumVerified && (
                      <span className="klplugin-review-tag" data-tone="ok">SHA-256 校验通过</span>
                    )}
                    {importPreview.riskLevel === "elevated" && (
                      <span className="klplugin-review-tag" data-tone="warn">高权限能力</span>
                    )}
                    {contribTags.map((tag) => (
                      <span key={tag} className="klplugin-review-tag">{tag}</span>
                    ))}
                  </div>
                </div>
              </div>

              <p className="klplugin-review-desc">{importPreview.tagline}</p>

              {importPreview.isUpgrade && (
                <div className="klplugin-callout" data-tone="info">
                  <div className="klplugin-callout-head">
                    <CalloutAlertIcon tone="info" />
                    <span>原地升级</span>
                  </div>
                  <div className="klplugin-callout-copy">
                    将从 v{importPreview.existingVersion} 升级到 v{importPreview.version}。仅更新插件代码包，既有配置、钥匙串凭据与隔离数据目录将完整保留。
                  </div>
                </div>
              )}

              {importPreview.riskNotice && (
                <div className="klplugin-callout" data-tone="warn">
                  <div className="klplugin-callout-head">
                    <CalloutAlertIcon tone="warn" />
                    <span>安全与风控提示</span>
                  </div>
                  <div className="klplugin-callout-copy">{importPreview.riskNotice}</div>
                </div>
              )}

              <div className="klplugin-review-section">
                <div className="klplugin-review-section-title">申请权限</div>
                <div className="klplugin-review-perms">
                  {displayPerms.map((perm) => {
                    const meta = KEYLINE_PLUGIN_PERMISSION_LABELS[perm];
                    return (
                      <span
                        key={perm}
                        className="klplugin-review-perm"
                        data-elevated={meta?.elevated || importPreview.elevatedPermissions.includes(perm) || undefined}
                      >
                        {meta?.label ?? perm}
                      </span>
                    );
                  })}
                </div>
              </div>

              {importPreview.supportsSidecar && importPreview.sidecarCommand && (
                <div className="klplugin-callout" data-tone="info">
                  <div className="klplugin-callout-head">
                    <CalloutAlertIcon tone="info" />
                    <span>托管后台服务（Sidecar）</span>
                  </div>
                  <div className="klplugin-callout-copy">
                    该插件声明了受控 Sidecar 后台服务{importPreview.sidecarDetached ? "（支持独立保活）" : ""}，按能力生命周期自动托管，不会开放任意 Shell。
                  </div>
                  <div className="klplugin-callout-code-row">
                    <span className="klplugin-review-section-title">声明命令：</span>
                    <code className="klplugin-code">{importPreview.sidecarCommand}</code>
                    {importPreview.sidecarInstallPackage && importPreview.sidecarInstallManager && (
                      <>
                        <span className="klplugin-review-section-title">· 支持一键安装：</span>
                        <code className="klplugin-code">
                          {importPreview.sidecarInstallManager} · {importPreview.sidecarInstallPackage}
                        </code>
                      </>
                    )}
                  </div>
                </div>
              )}

              <div className="klplugin-review-footnote">
                插件运行于独立子进程宿主，持久化数据隔离托管在 <code>plugins-data/{importPreview.slug}</code>，外部连接凭据仅加密写入系统钥匙串。
              </div>
            </div>
          );
        })()}
      </Modal>

      {/* Uninstall Confirmation Modal */}
      <Modal
        open={Boolean(confirmUninstallPlugin)}
        className="agent-form-modal klplugin-uninstall-modal"
        title={confirmUninstallPlugin ? `卸载「${confirmUninstallPlugin.manifest.name}」` : "卸载能力插件"}
        onCancel={() => setConfirmUninstallPlugin(null)}
        actions={confirmUninstallPlugin ? (
          <div className="klplugin-modal-actions">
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
          </div>
        ) : undefined}
      >
        {confirmUninstallPlugin && (
          <div className="klplugin-review-body">
            <p className="klplugin-review-desc">
              卸载后会立即停止「{confirmUninstallPlugin.manifest.name}」（<code>{confirmUninstallPlugin.slug}</code>）正在运行的插件进程与托管 Sidecar。
            </p>
            <label className="klplugin-delete-checkbox">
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
