import { invoke } from "@tauri-apps/api/core";
import { useEffect, useState } from "react";
import { Button, Modal, Switch } from "../../packages/ui/index.js";
import type { ToolRegistryRecord, ToolRunResult } from "../../packages/agent/protocol.ts";
import { ToolPanelHost } from "../a2ui/ToolPanelHost";
import { openPinnedToolWindow, toolSupportsA2UIPanel } from "../shared/tool-launcher";
import { ToolSchemaForm, type ToolExecutionDisplayResult } from "./ToolSchemaForm";

const PERMISSION_LABELS: Record<string, string> = {
  "fs:read": "只读本地文件",
  "fs:write": "写入本地文件",
  "net:read": "只读网络请求",
  "clipboard:write": "写入剪贴板",
  "env:read": "读取环境变量（脱敏）",
};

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
      const res = await invoke<{ filename: string; json: string }>("agent_workspace_rpc", {
        method: "tool_export_package",
        args: { toolId: tool.id },
      });
      const blob = new Blob([res.json], { type: "application/json;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = res.filename || `${tool.slug}.kltool.json`;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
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
    ? tool.permissions.map((p) => PERMISSION_LABELS[p] ?? p)
    : ["零权限 · 沙箱本地执行"];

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
                独立窗 ↗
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
