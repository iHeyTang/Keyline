import { invoke } from "@tauri-apps/api/core";
import { useCallback, useEffect, useRef, useState, type ChangeEvent } from "react";
import type { KeylinePluginImportPreview, KeylinePluginRecord } from "../../packages/agent/plugins/types.ts";
import { Button, Modal, Switch } from "../../packages/ui/index.js";
import { arrayBufferToBase64 } from "../panels/MicroToolModals";
import "../panels/plugin-surfaces.css";

function workspaceRpc<T>(method: string, args: Record<string, unknown> = {}) {
  return invoke<T>("agent_workspace_rpc", { method, args });
}

function summarizeContributions(manifest: KeylinePluginRecord["manifest"]): string[] {
  const c = manifest.contributes;
  const tags: string[] = [];
  if (c.workspacePanels?.length) tags.push(`工作区面板 ×${c.workspacePanels.length}`);
  if (c.workspaceHooks?.length) tags.push(`Worktree 钩子 ×${c.workspaceHooks.length}`);
  if (c.executionBackends?.length) tags.push(`执行后端 ×${c.executionBackends.length}`);
  if (c.contextActions?.length) tags.push(`上下文接管 ×${c.contextActions.length}`);
  if (c.projectSettings?.length) tags.push(`项目设置 ×${c.projectSettings.length}`);
  if (c.statusBadges?.length) tags.push(`顶栏徽章 ×${c.statusBadges.length}`);
  if (c.agentTools?.length) tags.push(`伙伴工具 ×${c.agentTools.length}`);
  if (c.connectors?.length) tags.push(`外部连接器 ×${c.connectors.length}`);
  return tags;
}

export function PluginsSettings() {
  const [plugins, setPlugins] = useState<KeylinePluginRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busySlug, setBusySlug] = useState<string | null>(null);
  const [dirInputOpen, setDirInputOpen] = useState(false);
  const [dirPath, setDirPath] = useState("");
  const [pendingSource, setPendingSource] = useState<{ archiveBase64?: string; directoryPath?: string } | null>(null);
  const [importPreview, setImportPreview] = useState<KeylinePluginImportPreview | null>(null);
  const [installing, setInstalling] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);

  const loadPlugins = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const list = await workspaceRpc<KeylinePluginRecord[]>("plugins_list");
      setPlugins(Array.isArray(list) ? list : []);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadPlugins();
  }, [loadPlugins]);

  const inspectSource = useCallback(async (source: { archiveBase64?: string; directoryPath?: string }) => {
    setError(null);
    try {
      const preview = await workspaceRpc<KeylinePluginImportPreview>("plugin_inspect", source);
      setPendingSource(source);
      setImportPreview(preview);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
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
      setError(err instanceof Error ? err.message : String(err));
    }
  }, [inspectSource]);

  const handleConfirmImport = useCallback(async () => {
    if (!pendingSource || installing) return;
    setInstalling(true);
    setError(null);
    try {
      await workspaceRpc("plugin_import", { ...pendingSource, enable: true });
      setImportPreview(null);
      setPendingSource(null);
      setDirInputOpen(false);
      setDirPath("");
      await loadPlugins();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setInstalling(false);
    }
  }, [installing, loadPlugins, pendingSource]);

  const handleToggle = useCallback(async (slug: string, enabled: boolean) => {
    setBusySlug(slug);
    setError(null);
    try {
      await workspaceRpc("plugin_toggle", { slug, enabled });
      await loadPlugins();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusySlug(null);
    }
  }, [loadPlugins]);

  const handleUninstall = useCallback(async (slug: string) => {
    setBusySlug(slug);
    setError(null);
    try {
      await workspaceRpc("plugin_uninstall", { slug, purgeData: false });
      await loadPlugins();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusySlug(null);
    }
  }, [loadPlugins]);

  const handleSidecarInstall = useCallback(async (slug: string) => {
    setBusySlug(slug);
    setError(null);
    try {
      await workspaceRpc("plugin_sidecar_install", { slug });
      await loadPlugins();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusySlug(null);
    }
  }, [loadPlugins]);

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
            accept=".klplugin,.klconn,.zip"
            style={{ display: "none" }}
            onChange={(e) => { void handleFileChange(e); }}
          />
          <Button variant="filled" size="small" onClick={() => fileRef.current?.click()}>
            + 导入 .klplugin 包
          </Button>
          <Button variant="glass" size="small" onClick={() => setDirInputOpen((v) => !v)}>
            从本地目录加载
          </Button>
          <Button variant="text" size="small" onClick={() => { void loadPlugins(); }}>
            刷新
          </Button>
        </div>
      </div>

      {dirInputOpen && (
        <div className="kl-plugin-card" style={{ marginBottom: 12 }}>
          <div style={{ display: "flex", gap: 8 }}>
            <input
              type="text"
              className="settings-input"
              style={{ flex: 1 }}
              value={dirPath}
              placeholder="输入本地插件目录绝对路径，例如 /path/to/Keyline-Terminal"
              onChange={(e) => setDirPath(e.target.value)}
            />
            <Button
              variant="filled"
              size="small"
              disabled={!dirPath.trim()}
              onClick={() => { void inspectSource({ directoryPath: dirPath.trim() }); }}
            >
              审查并导入
            </Button>
          </div>
        </div>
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
            可点击右上角导入 <code>keyline-worktree-env.klplugin</code>、<code>keyline-terminal.klplugin</code> 或 <code>keyline-remote-workspace.klplugin</code>，或从模板广场安装官方能力插件。
          </p>
        </div>
      ) : (
        <div className="kl-plugin-card-list">
          {plugins.map((plugin) => {
            const tags = summarizeContributions(plugin.manifest);
            const busy = busySlug === plugin.slug;
            return (
              <div key={plugin.slug} className="kl-plugin-card">
                <div className="kl-plugin-card-top">
                  <div className="kl-plugin-card-ident">
                    {plugin.iconDataUrl && (
                      <img src={plugin.iconDataUrl} alt="" className="kl-plugin-card-icon" />
                    )}
                    <div>
                      <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                        <strong>{plugin.manifest.name}</strong>
                        <span className="kl-plugin-tag">v{plugin.manifest.version}</span>
                        {plugin.checksumVerified && (
                          <span className="kl-plugin-tag" data-tone="ok">SHA-256 已校验</span>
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
                  <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                    <Switch
                      checked={plugin.enabled}
                      disabled={busy}
                      onChange={(e) => { void handleToggle(plugin.slug, e.target.checked); }}
                      aria-label={`切换插件 ${plugin.manifest.name}`}
                    />
                    <Button
                      variant="text"
                      size="small"
                      disabled={busy}
                      onClick={() => { void handleUninstall(plugin.slug); }}
                    >
                      卸载
                    </Button>
                  </div>
                </div>

                <div className="kl-plugin-tags">
                  {tags.map((t) => (
                    <span key={t} className="kl-plugin-tag">{t}</span>
                  ))}
                  {plugin.sidecar?.configured && (
                    <span className="kl-plugin-tag" data-tone={plugin.sidecar.installed ? "ok" : "warn"}>
                      Sidecar: {plugin.sidecar.installed ? (plugin.sidecar.detached ? "独立保活就绪" : "就绪") : "未安装"}
                    </span>
                  )}
                  {plugin.sidecar?.configured && !plugin.sidecar.installed && plugin.sidecar.canAutoInstall && (
                    <Button size="small" variant="glass" disabled={busy} onClick={() => { void handleSidecarInstall(plugin.slug); }}>
                      一键安装 Sidecar
                    </Button>
                  )}
                </div>

                {plugin.lastError && (
                  <p className="settings-note" style={{ color: "#ea580c", margin: 0 }}>
                    最近错误：{plugin.lastError}
                  </p>
                )}
              </div>
            );
          })}
        </div>
      )}

      <Modal
        open={Boolean(importPreview)}
        onCancel={() => {
          if (!installing) {
            setImportPreview(null);
            setPendingSource(null);
          }
        }}
        title={importPreview?.isUpgrade ? `升级插件：${importPreview.name}` : `安装插件：${importPreview?.name ?? ""}`}
        actions={(
          <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
            <Button variant="text" size="small" disabled={installing} onClick={() => { setImportPreview(null); setPendingSource(null); }}>
              取消
            </Button>
            <Button variant="filled" size="small" disabled={installing} onClick={() => { void handleConfirmImport(); }}>
              {installing ? "安装中…" : (importPreview?.isUpgrade ? "确认升级" : "授权并安装")}
            </Button>
          </div>
        )}
      >
        {importPreview && (
          <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
            <p className="settings-note" style={{ margin: 0 }}>{importPreview.tagline}</p>
            <div className="kl-plugin-tags">
              <span className="kl-plugin-tag">版本 v{importPreview.version}</span>
              <span className="kl-plugin-tag">{importPreview.category}</span>
              {importPreview.checksumVerified && <span className="kl-plugin-tag" data-tone="ok">SHA-256 校验通过</span>}
              {importPreview.supportsSidecar && (
                <span className="kl-plugin-tag" data-tone="warn">
                  Sidecar: {importPreview.sidecarCommand}{importPreview.sidecarDetached ? " (独立保活)" : ""}
                </span>
              )}
            </div>
            {importPreview.riskNotice && (
              <p className="settings-note" style={{ color: "#ea580c", margin: 0 }}>{importPreview.riskNotice}</p>
            )}
            <div>
              <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 4 }}>申请权限</div>
              <div className="kl-plugin-tags">
                {importPreview.permissions.map((p) => (
                  <span
                    key={p}
                    className="kl-plugin-tag"
                    data-tone={importPreview.elevatedPermissions.includes(p) ? "warn" : undefined}
                  >
                    {p}
                  </span>
                ))}
              </div>
            </div>
          </div>
        )}
      </Modal>
    </section>
  );
}
