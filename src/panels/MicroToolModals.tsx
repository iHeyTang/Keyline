import { invoke } from "@tauri-apps/api/core";
import { useEffect, useState } from "react";
import { Button, Modal, Switch } from "../../packages/ui/index.js";
import type {
  KtoolImportPreview,
  ToolDataInfo,
  ToolExportResult,
  ToolRegistryRecord,
  ToolRunResult,
} from "../../packages/agent/protocol.ts";
import {
  MICRO_TOOL_ELEVATED_PERMISSIONS,
  MICRO_TOOL_PERMISSION_LABELS,
} from "../../packages/agent/micro-tool-host-api.ts";
import { ToolPanelHost } from "../a2ui/ToolPanelHost";
import { useI18n, type tr } from "../shared/i18n";
import { openPinnedToolWindow, toolSupportsA2UIPanel } from "../shared/tool-launcher";
import { ToolSchemaForm, type ToolExecutionDisplayResult } from "./ToolSchemaForm";

export { MICRO_TOOL_PERMISSION_LABELS };

const ELEVATED_PERMISSIONS = MICRO_TOOL_ELEVATED_PERMISSIONS;

const MICRO_TOOL_PERMISSION_EN: Record<string, string> = {
  storage: "Managed local persistent data",
  secrets: "Secure vault (isolated access to this tool's secrets)",
  "fs:read": "Read-only local files",
  "fs:write": "Write local files",
  "net:read": "Read-only network requests (GET/HEAD)",
  "net:write": "Write network requests (POST/PUT/DELETE)",
  "clipboard:write": "Write to clipboard",
  "env:read": "Read environment variables (redacted)",
  "process:exec": "Run allowlisted scripts / local commands",
  "keyline:tasks:read": "Read Keyline Tasks, Inbox, and activity",
  "keyline:tasks:write": "Update existing Keyline Tasks (instructions / rename / status / project / ledger)",
  "keyline:projects:read": "Read Keyline projects, Wiki, documents, and artifacts",
  "keyline:projects:write": "Write Keyline project Wiki and versioned documents",
  "keyline:workspace:read": "Search and read Partners, Micro-Tools, Skills, and memory",
  "keyline:memory:write": "Update and delete Keyline unified memory",
  "keyline:automations:read": "Read Keyline schedules and watchers",
  "keyline:automations:write": "Manage or trigger Keyline schedules and watchers",
  "keyline:bitable:read": "List Feishu accounts and read authorized Bitable records",
  "keyline:sources:read": "Read the selected report or the latest report in a chosen folder",
  "keyline:connectors:read": "Read authorized Connections",
  "keyline:connectors:write": "Write external content via authorized Connections (GitHub / Apple / channel messages)",
  "keyline:tools:call": "Invoke other Keyline Micro-Tools",
};

function getMicroToolPermissionLabel(perm: string, t: typeof tr): string {
  const zh = MICRO_TOOL_PERMISSION_LABELS[perm];
  if (!zh) return perm;
  const en = MICRO_TOOL_PERMISSION_EN[perm];
  return en ? t(zh, en) : zh;
}

export function formatBytesCompact(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  const chunkSize = 0x8000;
  const parts: string[] = [];
  for (let i = 0; i < bytes.length; i += chunkSize) {
    parts.push(String.fromCharCode(...bytes.subarray(i, i + chunkSize)));
  }
  return btoa(parts.join(""));
}

export function downloadKtoolArchive(res: ToolExportResult): void {
  const binary = atob(res.archiveBase64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  const blob = new Blob([bytes], { type: "application/octet-stream" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = res.filename || `${res.slug}.ktool`;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function KtoolInstallReviewModal({
  preview,
  busy,
  error,
  onCancel,
  onConfirm,
}: {
  preview: KtoolImportPreview | null;
  busy: boolean;
  error?: string;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const { tr: t, isEn } = useI18n();
  if (!preview) return null;

  const formatLabel = preview.format === "ktool-zip-v2"
    ? t("ZIP 插件包 (.ktool)", "ZIP Plugin Package (.ktool)")
    : preview.format === "ktool-json-v1"
      ? t("兼容 JSON v1", "Legacy JSON v1")
      : t("本地文件夹", "Local Folder");
  const scripts = preview.exec?.scripts ?? [];
  const commands = preview.exec?.commands ?? [];
  const hasExecPolicy = scripts.length > 0 || commands.length > 0;

  return (
    <Modal
      open
      className="agent-form-modal ktool-install-modal"
      title={preview.isUpgrade ? t("升级插件包", "Upgrade Plugin Package") : t("安装插件包", "Install Plugin Package")}
      onCancel={() => { if (!busy) onCancel(); }}
      actions={(
        <div className="ktool-modal-actions">
          <Button variant="text" disabled={busy} onClick={onCancel}>{t("取消", "Cancel")}</Button>
          <Button variant="filled" disabled={busy} onClick={onConfirm}>
            {busy ? t("安装中…", "Installing…") : preview.isUpgrade ? t("确认升级", "Confirm Upgrade") : t("确认安装", "Confirm Install")}
          </Button>
        </div>
      )}
    >
      <div className="ktool-review-body">
        <div className="ktool-review-hero">
          {preview.iconDataUrl ? (
            <img className="ktool-review-icon" src={preview.iconDataUrl} alt="" />
          ) : (
            <div className="ktool-review-icon-fallback" aria-hidden="true">
              <svg width="20" height="20" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
                <path d="m8 2.2 1.4 3.5 3.6 1.3-3.6 1.4L8 12l-1.4-3.6L3 7l3.6-1.3L8 2.2Z" />
              </svg>
            </div>
          )}
          <div className="ktool-review-head">
            <div className="ktool-review-title-row">
              <span className="ktool-review-title">{preview.title}</span>
              <span className="ktool-review-ver">v{preview.version}</span>
            </div>
            <div className="ktool-review-meta">
              <span>{preview.slug}</span>
              {preview.author && <span>· {preview.author}</span>}
              <span>· {t("{count} 个文件（{size}）", preview.fileCount === 1 ? "{count} file ({size})" : "{count} files ({size})", { count: preview.fileCount, size: formatBytesCompact(preview.totalBytes) })}</span>
            </div>
            <div className="ktool-review-tags">
              <span className="ktool-review-tag">{formatLabel}</span>
              <span className="ktool-review-tag">{preview.ui === "a2ui" ? t("A2UI 交互面板", "A2UI Interactive Panel") : t("A2UI / 表单", "A2UI / Form")}</span>
              {preview.materialInput && (
                <span className="ktool-review-tag">
                  {t("仅按选择接收 {types}，最多 {n} 项", "Only selected {types}, up to {n} items", {
                    types: [...preview.materialInput.extensions.map(ext => "." + ext),
                      ...(preview.materialInput.acceptsText ? [t("选中文本", "text")] : [])].join(" / "),
                    n: preview.materialInput.maxFiles,
                  })}
                </span>
              )}
              {preview.checksumVerified && (
                <span className="ktool-review-tag" data-tone="ok">{t("SHA-256 校验通过", "SHA-256 Verified")}</span>
              )}
            </div>
          </div>
        </div>

        {preview.description && (
          <p className="ktool-review-desc">{preview.description}</p>
        )}

        {preview.isUpgrade && (
          <div className="ktool-review-callout" data-tone="info">
            {isEn ? (
              <>
                Upgrading from <strong>v{preview.existingVersion || "1.0.0"}</strong> to <strong>v{preview.version}</strong>. Only the plugin code package will be updated; locally managed persistent data will be preserved.
              </>
            ) : (
              <>
                将从 <strong>v{preview.existingVersion || "1.0.0"}</strong> 升级到 <strong>v{preview.version}</strong>。仅更新插件代码包，本体托管的本地持久化数据将完整保留。
              </>
            )}
          </div>
        )}

        <div className="ktool-review-section">
          <div className="ktool-review-section-title">{t("申请权限", "Requested Permissions")}</div>
          <div className="ktool-review-perms">
            {preview.permissions.length > 0 ? (
              preview.permissions.map((perm) => (
                <span
                  key={perm}
                  className="ktool-review-perm"
                  data-elevated={ELEVATED_PERMISSIONS.has(perm) || undefined}
                >
                  {getMicroToolPermissionLabel(perm, t)}
                </span>
              ))
            ) : (
              <span className="ktool-review-perm">{t("标准沙盒 · 仅访问自身托管数据目录", "Standard Sandbox · Own managed data directory only")}</span>
            )}
          </div>
        </div>

        {(preview.permissions.includes("process:exec") || hasExecPolicy) && (
          <div className="ktool-review-callout" data-tone="warn">
            <div className="ktool-review-callout-title">{t("脚本与外部命令白名单", "Script & External Command Allowlist")}</div>
            <div className="ktool-review-callout-copy">
              {t("该插件申请了受控脚本执行能力。Keyline 仅放行以下白名单条目，不会开放任意 Shell：", "This plugin requests controlled script execution. Keyline only allows the entries below and never exposes arbitrary shell access:")}
            </div>
            {scripts.length > 0 && (
              <div className="ktool-review-exec-group">
                <span className="ktool-review-exec-label">{t("包内脚本：", "Bundled scripts:")}</span>
                {scripts.map((s) => (
                  <code key={s} className="ktool-review-code">{s}</code>
                ))}
              </div>
            )}
            {commands.length > 0 && (
              <div className="ktool-review-exec-group">
                <span className="ktool-review-exec-label">{t("外部命令：", "External commands:")}</span>
                {commands.map((c) => (
                  <code key={c} className="ktool-review-code">{c}</code>
                ))}
              </div>
            )}
            {!hasExecPolicy && (
              <div className="ktool-review-callout-copy">{t("（清单未声明具体白名单条目，运行时不会放行任何外部命令）", "(No specific allowlist entries declared in manifest; no external commands will be allowed at runtime)")}</div>
            )}
          </div>
        )}

        <div className="ktool-review-footnote">
          {isEn ? (
            <>
              Persistent data is managed by Keyline inside the isolated directory <code>micro-tools-data/{preview.slug}</code>. The plugin can only read and write within its own directory boundary and can be cleaned up on uninstall.
            </>
          ) : (
            <>
              持久化数据由 Keyline 统一托管在隔离目录 <code>micro-tools-data/{preview.slug}</code> 内，插件只能在自己的目录边界内读写，卸载时可按需清理。
            </>
          )}
        </div>

        {error && <div className="ktool-review-error">{error}</div>}
      </div>
    </Modal>
  );
}

export function ToolDeleteConfirmModal({
  tool,
  dataInfo,
  busy,
  onCancel,
  onConfirm,
}: {
  tool: ToolRegistryRecord | null;
  dataInfo: ToolDataInfo | null;
  busy: boolean;
  onCancel: () => void;
  onConfirm: (purgeData: boolean) => void;
}) {
  const { tr: t } = useI18n();
  const [purgeData, setPurgeData] = useState(false);

  useEffect(() => {
    setPurgeData(false);
  }, [tool?.id]);

  if (!tool) return null;

  const hasData = Boolean(dataInfo && dataInfo.exists && dataInfo.fileCount > 0);

  return (
    <Modal
      open
      className="agent-form-modal ktool-delete-modal"
      title={t("删除「{title}」", 'Delete "{title}"', { title: tool.title })}
      onCancel={() => { if (!busy) onCancel(); }}
      actions={(
        <div className="ktool-modal-actions">
          <Button variant="text" disabled={busy} onClick={onCancel}>{t("取消", "Cancel")}</Button>
          <Button
            variant="filled"
            data-destructive="true"
            disabled={busy}
            onClick={() => onConfirm(purgeData)}
          >
            {busy ? t("删除中…", "Deleting…") : t("确认删除", "Confirm Delete")}
          </Button>
        </div>
      )}
    >
      <div className="ktool-review-body">
        <p className="ktool-review-desc">
          {t("将从工具列表与本机代码包目录移除「{title}」。", 'This will remove "{title}" from your tools list and local package directory.', { title: tool.title })}
        </p>
        {hasData ? (
          <label className="ktool-delete-checkbox">
            <input
              type="checkbox"
              checked={purgeData}
              disabled={busy}
              onChange={(e) => setPurgeData(e.target.checked)}
            />
            <span>
              {t("同时清空 Keyline 托管的本地持久化数据（{count} 个文件，{size}）", dataInfo!.fileCount === 1 ? "Also purge Keyline-managed local persistent data ({count} file, {size})" : "Also purge Keyline-managed local persistent data ({count} files, {size})", { count: dataInfo!.fileCount, size: formatBytesCompact(dataInfo!.bytes) })}
            </span>
          </label>
        ) : (
          <div className="ktool-review-footnote">
            {t("该工具当前没有产生本地持久化数据。", "This tool currently has no local persistent data.")}
          </div>
        )}
      </div>
    </Modal>
  );
}

export function MicroToolRunnerModal({
  tool,
  initialInput,
  onClose,
  onChanged,
  onOpenTool,
  onOpenLink,
}: {
  tool: ToolRegistryRecord | null;
  initialInput?: Record<string, unknown>;
  onClose: () => void;
  onChanged?: () => void;
  onOpenTool?: (toolId: string, initialInput?: Record<string, unknown>) => void;
  onOpenLink?: (url: string) => void;
}) {
  const { tr: t } = useI18n();
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<ToolExecutionDisplayResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [busyMeta, setBusyMeta] = useState(false);
  const [exportNotice, setExportNotice] = useState("");

  useEffect(() => {
    setRunning(false);
    setResult(null);
    setError(null);
    setConfirmDelete(false);
    setBusyMeta(false);
    setExportNotice("");
  }, [tool?.id]);

  if (!tool) return null;

  const isA2UIPanel = toolSupportsA2UIPanel(tool);

  const handleRun = async (args: Record<string, unknown>) => {
    if (running) return;
    setRunning(true);
    setError(null);
    try {
      const res = await invoke<ToolRunResult>("agent_workspace_rpc", {
        method: "tool_run",
        args: {
          toolId: tool.id,
          input: args,
          actor: "human",
        },
      });
      setResult({
        output: res.output,
        artifacts: res.artifacts,
        ...(res.a2ui ? { a2ui: res.a2ui } : {}),
        ...(res.viewHtml ? { viewHtml: res.viewHtml } : {}),
        durationMs: res.durationMs,
      });
      onChanged?.();
    } catch (failure) {
      setError(typeof failure === "string" ? failure : failure instanceof Error ? failure.message : t("运行小工具失败。", "Failed to run Micro-Tool."));
    } finally {
      setRunning(false);
    }
  };

  const handleToggleLauncher = async (next: boolean) => {
    if (busyMeta) return;
    setBusyMeta(true);
    try {
      await invoke("agent_workspace_rpc", {
        method: "tool_set_launcher",
        args: { id: tool.id, showInLauncher: next },
      });
      onChanged?.();
    } catch (failure) {
      setError(typeof failure === "string" ? failure : t("更新闪派展示状态失败。", "Failed to update Quick Dispatch visibility."));
    } finally {
      setBusyMeta(false);
    }
  };

  const handleExportKtool = async () => {
    if (busyMeta) return;
    setBusyMeta(true);
    setError(null);
    try {
      const res = await invoke<ToolExportResult>("agent_workspace_rpc", {
        method: "tool_export_package",
        args: { toolId: tool.id },
      });
      downloadKtoolArchive(res);
      setExportNotice(t("已导出 {filename}", "Exported {filename}", { filename: res.filename }));
      window.setTimeout(() => setExportNotice(""), 2400);
    } catch (failure) {
      setError(typeof failure === "string" ? failure : t("导出 .ktool 工具包失败。", "Failed to export .ktool package."));
    } finally {
      setBusyMeta(false);
    }
  };

  const handleDelete = async () => {
    if (busyMeta) return;
    setBusyMeta(true);
    try {
      await invoke("agent_workspace_rpc", {
        method: "tool_delete",
        args: { id: tool.id },
      });
      onChanged?.();
      onClose();
    } catch (failure) {
      setError(typeof failure === "string" ? failure : t("删除小工具失败。", "Failed to delete Micro-Tool."));
    } finally {
      setBusyMeta(false);
    }
  };

  const permBadges = tool.permissions.length > 0
    ? tool.permissions.map((p) => getMicroToolPermissionLabel(p, t))
    : [t("标准沙盒 · 托管数据目录", "Standard Sandbox · Managed Data Directory")];

  return (
    <Modal
      open
      className={isA2UIPanel ? "agent-form-modal a2ui-tool-modal" : "agent-form-modal pp-vibe-tool-modal"}
      title={tool.title}
      onCancel={onClose}
      actions={(
        <div className="pp-vibe-runner-footer">
          <div className="pp-vibe-runner-footer-left" style={{ display: "inline-flex", alignItems: "center", gap: 12 }}>
            {isA2UIPanel && (
              <Button
                variant="glass"
                size="small"
                onClick={() => {
                  void openPinnedToolWindow({ toolId: tool.id, title: tool.title, initialInput })
                    .then(() => onClose())
                    .catch(() => {});
                }}
              >
                {t("在独立窗口打开", "Open in Standalone Window")}
              </Button>
            )}
            {tool.sourceKind !== "builtin" && (
              <>
                <button
                  type="button"
                  className="pp-text-link"
                  disabled={busyMeta}
                  onClick={() => { void handleExportKtool(); }}
                >
                  {exportNotice || t("导出 .ktool", "Export .ktool")}
                </button>
                {confirmDelete ? (
                  <>
                    <button
                      type="button"
                      className="pp-text-link"
                      data-destructive="true"
                      disabled={busyMeta}
                      onClick={() => { void handleDelete(); }}
                    >
                      {t("确认删除", "Confirm Delete")}
                    </button>
                    <button
                      type="button"
                      className="pp-text-link"
                      onClick={() => setConfirmDelete(false)}
                    >
                      {t("取消", "Cancel")}
                    </button>
                  </>
                ) : (
                  <button
                    type="button"
                    className="pp-text-link"
                    data-destructive="true"
                    onClick={() => setConfirmDelete(true)}
                  >
                    {t("删除", "Delete")}
                  </button>
                )}
              </>
            )}
          </div>
          <Button variant="text" onClick={onClose}>{t("关闭", "Close")}</Button>
        </div>
      )}
    >
      {isA2UIPanel ? (
        <div className="a2ui-tool-modal-stage">
          <ToolPanelHost
            toolId={tool.id}
            title={tool.title}
            initialInput={initialInput}
            onOpenTool={onOpenTool}
            onOpenLink={onOpenLink}
            onUsageChanged={onChanged}
          />
        </div>
      ) : (
        <>
          <div className="pp-vibe-runner-head-meta">
            <div className="pp-vibe-perm-list">
              {permBadges.map((label) => (
                <span key={label} className="pp-vibe-badge">{label}</span>
              ))}
            </div>
            <label className="pp-vibe-launcher-toggle">
              <span>{t("闪派可见", "Show in Quick Dispatch")}</span>
              <Switch
                checked={tool.showInLauncher}
                disabled={busyMeta}
                aria-label={t("在闪派中显示", "Show in Quick Dispatch")}
                onChange={(e) => { void handleToggleLauncher(e.target.checked); }}
              />
            </label>
          </div>

          <ToolSchemaForm
            schema={tool.inputSchema}
            submitLabel={t("运行", "Run")}
            running={running}
            disabled={!tool.enabled}
            result={result}
            error={error}
            onRun={handleRun}
            onOpenLink={onOpenLink}
          />
        </>
      )}
    </Modal>
  );
}
