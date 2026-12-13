import { invoke } from "@tauri-apps/api/core";
import { useEffect, useState } from "react";
import { Button, Modal, Switch } from "../../packages/ui/index.js";
import type {
  KltoolImportPreview,
  ToolDataInfo,
  ToolExportResult,
  ToolRegistryRecord,
  ToolRunResult,
} from "../../packages/agent/protocol.ts";
import { ToolPanelHost } from "../a2ui/ToolPanelHost";
import { openPinnedToolWindow, toolSupportsA2UIPanel } from "../shared/tool-launcher";
import { ToolSchemaForm, type ToolExecutionDisplayResult } from "./ToolSchemaForm";

export const MICRO_TOOL_PERMISSION_LABELS: Record<string, string> = {
  storage: "托管本地持久化数据",
  secrets: "安全密钥库（隔离读取本工具密钥）",
  "fs:read": "只读本地文件",
  "fs:write": "写入本地文件",
  "net:read": "只读网络请求（GET/HEAD）",
  "net:write": "写入网络请求（POST/PUT/DELETE）",
  "clipboard:write": "写入剪贴板",
  "env:read": "读取环境变量（脱敏）",
  "process:exec": "执行白名单脚本 / 本地命令",
};

const ELEVATED_PERMISSIONS = new Set(["process:exec", "fs:write", "net:write"]);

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

export function downloadKltoolArchive(res: ToolExportResult): void {
  const binary = atob(res.archiveBase64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  const blob = new Blob([bytes], { type: "application/octet-stream" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = res.filename || `${res.slug}.kltool`;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function KltoolInstallReviewModal({
  preview,
  busy,
  error,
  onCancel,
  onConfirm,
}: {
  preview: KltoolImportPreview | null;
  busy: boolean;
  error?: string;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  if (!preview) return null;

  const formatLabel = preview.format === "kltool-zip-v2"
    ? "ZIP 插件包 (.kltool)"
    : preview.format === "kltool-json-v1"
      ? "兼容 JSON v1"
      : "本地文件夹";
  const scripts = preview.exec?.scripts ?? [];
  const commands = preview.exec?.commands ?? [];
  const hasExecPolicy = scripts.length > 0 || commands.length > 0;

  return (
    <Modal
      open
      className="agent-form-modal kltool-install-modal"
      title={preview.isUpgrade ? "升级插件包" : "安装插件包"}
      onCancel={() => { if (!busy) onCancel(); }}
      actions={(
        <div className="kltool-modal-actions">
          <Button variant="text" disabled={busy} onClick={onCancel}>取消</Button>
          <Button variant="filled" disabled={busy} onClick={onConfirm}>
            {busy ? "安装中…" : preview.isUpgrade ? "确认升级" : "确认安装"}
          </Button>
        </div>
      )}
    >
      <div className="kltool-review-body">
        <div className="kltool-review-hero">
          {preview.iconDataUrl ? (
            <img className="kltool-review-icon" src={preview.iconDataUrl} alt="" />
          ) : (
            <div className="kltool-review-icon-fallback" aria-hidden="true">
              <svg width="20" height="20" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
                <path d="m8 2.2 1.4 3.5 3.6 1.3-3.6 1.4L8 12l-1.4-3.6L3 7l3.6-1.3L8 2.2Z" />
              </svg>
            </div>
          )}
          <div className="kltool-review-head">
            <div className="kltool-review-title-row">
              <span className="kltool-review-title">{preview.title}</span>
              <span className="kltool-review-ver">v{preview.version}</span>
            </div>
            <div className="kltool-review-meta">
              <span>{preview.slug}</span>
              {preview.author && <span>· {preview.author}</span>}
              <span>· {preview.fileCount} 个文件（{formatBytesCompact(preview.totalBytes)}）</span>
            </div>
            <div className="kltool-review-tags">
              <span className="kltool-review-tag">{formatLabel}</span>
              <span className="kltool-review-tag">{preview.ui === "a2ui" ? "A2UI 交互面板" : "A2UI / 表单"}</span>
              {preview.checksumVerified && (
                <span className="kltool-review-tag" data-tone="ok">SHA-256 校验通过</span>
              )}
            </div>
          </div>
        </div>

        {preview.description && (
          <p className="kltool-review-desc">{preview.description}</p>
        )}

        {preview.isUpgrade && (
          <div className="kltool-review-callout" data-tone="info">
            将从 <strong>v{preview.existingVersion || "1.0.0"}</strong> 升级到 <strong>v{preview.version}</strong>。仅更新插件代码包，本体托管的本地持久化数据将完整保留。
          </div>
        )}

        <div className="kltool-review-section">
          <div className="kltool-review-section-title">申请权限</div>
          <div className="kltool-review-perms">
            {preview.permissions.length > 0 ? (
              preview.permissions.map((perm) => (
                <span
                  key={perm}
                  className="kltool-review-perm"
                  data-elevated={ELEVATED_PERMISSIONS.has(perm) || undefined}
                >
                  {MICRO_TOOL_PERMISSION_LABELS[perm] ?? perm}
                </span>
              ))
            ) : (
              <span className="kltool-review-perm">标准沙盒 · 仅访问自身托管数据目录</span>
            )}
          </div>
        </div>

        {(preview.permissions.includes("process:exec") || hasExecPolicy) && (
          <div className="kltool-review-callout" data-tone="warn">
            <div className="kltool-review-callout-title">脚本与外部命令白名单</div>
            <div className="kltool-review-callout-copy">
              该插件申请了受控脚本执行能力。Keyline 仅放行以下白名单条目，不会开放任意 Shell：
            </div>
            {scripts.length > 0 && (
              <div className="kltool-review-exec-group">
                <span className="kltool-review-exec-label">包内脚本：</span>
                {scripts.map((s) => (
                  <code key={s} className="kltool-review-code">{s}</code>
                ))}
              </div>
            )}
            {commands.length > 0 && (
              <div className="kltool-review-exec-group">
                <span className="kltool-review-exec-label">外部命令：</span>
                {commands.map((c) => (
                  <code key={c} className="kltool-review-code">{c}</code>
                ))}
              </div>
            )}
            {!hasExecPolicy && (
              <div className="kltool-review-callout-copy">（清单未声明具体白名单条目，运行时不会放行任何外部命令）</div>
            )}
          </div>
        )}

        <div className="kltool-review-footnote">
          持久化数据由 Keyline 统一托管在隔离目录 <code>micro-tools-data/{preview.slug}</code> 内，插件只能在自己的目录边界内读写，卸载时可按需清理。
        </div>

        {error && <div className="kltool-review-error">{error}</div>}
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
  const [purgeData, setPurgeData] = useState(false);

  useEffect(() => {
    setPurgeData(false);
  }, [tool?.id]);

  if (!tool) return null;

  const hasData = Boolean(dataInfo && dataInfo.exists && dataInfo.fileCount > 0);

  return (
    <Modal
      open
      className="agent-form-modal kltool-delete-modal"
      title={`删除「${tool.title}」`}
      onCancel={() => { if (!busy) onCancel(); }}
      actions={(
        <div className="kltool-modal-actions">
          <Button variant="text" disabled={busy} onClick={onCancel}>取消</Button>
          <Button
            variant="filled"
            data-destructive="true"
            disabled={busy}
            onClick={() => onConfirm(purgeData)}
          >
            {busy ? "删除中…" : "确认删除"}
          </Button>
        </div>
      )}
    >
      <div className="kltool-review-body">
        <p className="kltool-review-desc">
          将从工具列表与本机代码包目录移除「{tool.title}」。
        </p>
        {hasData ? (
          <label className="kltool-delete-checkbox">
            <input
              type="checkbox"
              checked={purgeData}
              disabled={busy}
              onChange={(e) => setPurgeData(e.target.checked)}
            />
            <span>
              同时清空 Keyline 托管的本地持久化数据（{dataInfo!.fileCount} 个文件，{formatBytesCompact(dataInfo!.bytes)}）
            </span>
          </label>
        ) : (
          <div className="kltool-review-footnote">
            该工具当前没有产生本地持久化数据。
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
      setError(typeof failure === "string" ? failure : failure instanceof Error ? failure.message : "运行微工具失败。");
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
      setError(typeof failure === "string" ? failure : "更新闪派展示状态失败。");
    } finally {
      setBusyMeta(false);
    }
  };

  const handleExportKltool = async () => {
    if (busyMeta) return;
    setBusyMeta(true);
    setError(null);
    try {
      const res = await invoke<ToolExportResult>("agent_workspace_rpc", {
        method: "tool_export_package",
        args: { toolId: tool.id },
      });
      downloadKltoolArchive(res);
      setExportNotice(`已导出 ${res.filename}`);
      window.setTimeout(() => setExportNotice(""), 2400);
    } catch (failure) {
      setError(typeof failure === "string" ? failure : "导出 .kltool 工具包失败。");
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
      setError(typeof failure === "string" ? failure : "删除小工具失败。");
    } finally {
      setBusyMeta(false);
    }
  };

  const permBadges = tool.permissions.length > 0
    ? tool.permissions.map((p) => MICRO_TOOL_PERMISSION_LABELS[p] ?? p)
    : ["标准沙盒 · 托管数据目录"];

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
                在独立窗口打开
              </Button>
            )}
            {tool.sourceKind !== "builtin" && (
              <>
                <button
                  type="button"
                  className="pp-text-link"
                  disabled={busyMeta}
                  onClick={() => { void handleExportKltool(); }}
                >
                  {exportNotice || "导出 .kltool"}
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
                      确认删除
                    </button>
                    <button
                      type="button"
                      className="pp-text-link"
                      onClick={() => setConfirmDelete(false)}
                    >
                      取消
                    </button>
                  </>
                ) : (
                  <button
                    type="button"
                    className="pp-text-link"
                    data-destructive="true"
                    onClick={() => setConfirmDelete(true)}
                  >
                    删除
                  </button>
                )}
              </>
            )}
          </div>
          <Button variant="text" onClick={onClose}>关闭</Button>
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
              <span>闪派可见</span>
              <Switch
                checked={tool.showInLauncher}
                disabled={busyMeta}
                aria-label="在闪派中显示"
                onChange={(e) => { void handleToggleLauncher(e.target.checked); }}
              />
            </label>
          </div>

          <ToolSchemaForm
            schema={tool.inputSchema}
            submitLabel="运行"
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
