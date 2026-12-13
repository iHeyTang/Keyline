import { useEffect, useMemo, useState } from "react";
import type {
  TaskProject,
  ToolDataInfo,
  ToolRegistryRecord,
  ToolScopeMode,
} from "../../packages/agent/protocol.ts";
import { Button, Modal, Switch } from "../../packages/ui/index.js";
import { effectiveToolScopeMode } from "../shared/capability-scope";
import { formatBytesCompact } from "./MicroToolModals";

export interface ToolSettingsModalProps {
  open: boolean;
  tool: ToolRegistryRecord | null;
  projects: readonly TaskProject[];
  currentProject?: TaskProject;
  dataInfo: ToolDataInfo | null;
  dataScopeLabel?: string;
  busy: boolean;
  pinned?: boolean;
  onClose: () => void;
  onTogglePinned?: () => void;
  onToggleEnabled: (enabled: boolean) => Promise<void> | void;
  onToggleLauncher: (visible: boolean) => Promise<void> | void;
  onSetScope?: (scopeMode: ToolScopeMode, projectId?: string) => Promise<void> | void;
  onGeneralize?: (project: TaskProject) => void;
  onRevealSource?: () => Promise<void> | void;
  onRevealData?: () => Promise<void> | void;
  onClearData?: () => Promise<void> | void;
  onExport?: () => Promise<void> | void;
  onRequestDelete?: () => void;
}

const SCOPE_HINTS: Record<ToolScopeMode, string> = {
  project: "仅在所选项目的工具箱与会话中展示，适合与单一仓库强绑定的工具。",
  project_bound: "所有项目共用工具代码，但每个项目拥有各自隔离的本地数据目录。",
  global: "不绑定具体项目，固定显示在日常通用工具栏中随时使用。",
};

export function ToolSettingsModal({
  open,
  tool,
  projects,
  currentProject,
  dataInfo,
  dataScopeLabel,
  busy,
  pinned,
  onClose,
  onTogglePinned,
  onToggleEnabled,
  onToggleLauncher,
  onSetScope,
  onGeneralize,
  onRevealSource,
  onRevealData,
  onClearData,
  onExport,
  onRequestDelete,
}: ToolSettingsModalProps) {
  const [confirmClearData, setConfirmClearData] = useState(false);

  useEffect(() => {
    setConfirmClearData(false);
  }, [open, tool?.id]);

  const activeProjects = useMemo(
    () => projects.filter((p) => !p.archived),
    [projects],
  );

  if (!open || !tool) return null;

  const isBuiltin = tool.sourceKind === "builtin";
  const scopeMode = effectiveToolScopeMode(tool);
  const canEditScope = !isBuiltin && Boolean(onSetScope) && (scopeMode !== "global" || activeProjects.length > 0);
  const selectedProjectId = tool.projectId ?? currentProject?.id ?? activeProjects[0]?.id ?? "";
  const boundProject = activeProjects.find((p) => p.id === selectedProjectId)
    ?? (currentProject && currentProject.id === selectedProjectId ? currentProject : undefined);
  const hasData = Boolean(dataInfo && dataInfo.fileCount > 0);
  const dataSummary = hasData
    ? `${dataInfo!.fileCount} 文件 · ${formatBytesCompact(dataInfo!.bytes)}`
    : "暂无数据";

  return (
    <Modal
      open
      className="agent-form-modal tool-settings-modal"
      title={`「${tool.title}」设置`}
      description={tool.description || (isBuiltin ? "管理此内置工具的显示与启停状态。" : "管理此工具的开关、适用范围与本地数据。")}
      onCancel={() => { if (!busy) onClose(); }}
      actions={(
        <div className="tool-settings-footer">
          <div>
            {!isBuiltin && onRequestDelete && (
              <Button
                variant="text"
                size="small"
                className="tool-settings-delete-btn"
                disabled={busy}
                onClick={() => {
                  onClose();
                  onRequestDelete();
                }}
              >
                删除工具…
              </Button>
            )}
          </div>
          <Button variant="filled" size="small" disabled={busy} onClick={onClose}>
            完成
          </Button>
        </div>
      )}
    >
      <div className="tool-settings-body">
        <section className="tool-settings-section">
          <div className="tool-settings-section-head">
            <span className="tool-settings-section-title">基础</span>
          </div>
          <div className="tool-settings-card">
            <label className="tool-settings-row">
              <span className="tool-settings-row-copy">
                <span className="tool-settings-row-label">启用工具</span>
                <span className="tool-settings-row-desc">停用后将从工具栏与闪派候选中隐藏</span>
              </span>
              <Switch
                checked={tool.enabled}
                disabled={busy}
                onChange={(e) => { void onToggleEnabled(e.target.checked); }}
              />
            </label>

            <label className="tool-settings-row" data-disabled={(!tool.enabled) || undefined}>
              <span className="tool-settings-row-copy">
                <span className="tool-settings-row-label">在闪派中可见</span>
                <span className="tool-settings-row-desc">允许通过闪派 / Launcher 快速唤起</span>
              </span>
              <Switch
                checked={tool.showInLauncher}
                disabled={busy || !tool.enabled}
                onChange={(e) => { void onToggleLauncher(e.target.checked); }}
              />
            </label>

            {onTogglePinned && (
              <label className="tool-settings-row" data-disabled={(!tool.enabled) || undefined}>
                <span className="tool-settings-row-copy">
                  <span className="tool-settings-row-label">置顶到列表顶部</span>
                  <span className="tool-settings-row-desc">固定在日常工具列表最上方</span>
                </span>
                <Switch
                  checked={Boolean(pinned)}
                  disabled={busy || !tool.enabled}
                  onChange={() => { onTogglePinned(); }}
                />
              </label>
            )}
          </div>
        </section>

        {canEditScope && (
          <section className="tool-settings-section">
            <div className="tool-settings-section-head">
              <span className="tool-settings-section-title">适用范围</span>
            </div>
            <div className="tool-settings-card">
              <div className="tool-settings-scope-block">
                <div className="tool-settings-scope-tabs" role="radiogroup" aria-label="工具适用范围">
                  <button
                    type="button"
                    role="radio"
                    aria-checked={scopeMode === "project"}
                    className="tool-settings-scope-tab"
                    data-active={scopeMode === "project" || undefined}
                    disabled={busy || activeProjects.length === 0}
                    onClick={() => {
                      const targetId = selectedProjectId || activeProjects[0]?.id;
                      if (targetId) void onSetScope?.("project", targetId);
                    }}
                  >
                    指定项目
                  </button>
                  <button
                    type="button"
                    role="radio"
                    aria-checked={scopeMode === "project_bound"}
                    className="tool-settings-scope-tab"
                    data-active={scopeMode === "project_bound" || undefined}
                    disabled={busy}
                    onClick={() => { void onSetScope?.("project_bound"); }}
                  >
                    所有项目复用
                  </button>
                  <button
                    type="button"
                    role="radio"
                    aria-checked={scopeMode === "global"}
                    className="tool-settings-scope-tab"
                    data-active={scopeMode === "global" || undefined}
                    disabled={busy}
                    onClick={() => { void onSetScope?.("global"); }}
                  >
                    日常通用
                  </button>
                </div>
                <p className="tool-settings-scope-hint">{SCOPE_HINTS[scopeMode]}</p>
              </div>

              {scopeMode === "project" && activeProjects.length > 0 && (
                <div className="tool-settings-row">
                  <span className="tool-settings-row-label">归属项目</span>
                  <div className="tool-settings-project-select-wrap">
                    {boundProject && (
                      <span
                        className="pp-project-dot-xs"
                        style={{ background: boundProject.color }}
                        aria-hidden="true"
                      />
                    )}
                    <select
                      className="tool-settings-select"
                      aria-label="归属项目"
                      value={selectedProjectId}
                      disabled={busy}
                      onChange={(e) => {
                        const nextId = e.target.value;
                        if (nextId && nextId !== tool.projectId) {
                          void onSetScope?.("project", nextId);
                        }
                      }}
                    >
                      {activeProjects.map((proj) => (
                        <option key={proj.id} value={proj.id}>
                          {proj.name}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>
              )}

              {scopeMode === "project" && boundProject && onGeneralize && (
                <div className="tool-settings-row">
                  <span className="tool-settings-row-copy">
                    <span className="tool-settings-row-label">复用改造</span>
                    <span className="tool-settings-row-desc">移除硬编码路径，改造成通用微工具</span>
                  </span>
                  <Button
                    variant="glass"
                    size="small"
                    disabled={busy}
                    onClick={() => {
                      onClose();
                      onGeneralize(boundProject);
                    }}
                  >
                    让伙伴改造…
                  </Button>
                </div>
              )}
            </div>
          </section>
        )}

        {!isBuiltin && (
          <section className="tool-settings-section">
            <div className="tool-settings-section-head">
              <span className="tool-settings-section-title">{dataScopeLabel || "本地数据与文件"}</span>
              <span className="tool-settings-section-meta">{dataSummary}</span>
            </div>
            <div className="tool-settings-card">
              <div className="tool-settings-actions-grid">
                {onRevealSource && (
                  <Button
                    variant="glass"
                    size="small"
                    disabled={busy}
                    onClick={() => { void onRevealSource(); }}
                  >
                    打开源码目录
                  </Button>
                )}
                {onRevealData && (
                  <Button
                    variant="glass"
                    size="small"
                    disabled={busy}
                    onClick={() => { void onRevealData(); }}
                  >
                    打开数据目录
                  </Button>
                )}
                {onExport && (
                  <Button
                    variant="glass"
                    size="small"
                    disabled={busy}
                    onClick={() => { void onExport(); }}
                  >
                    导出 .kltool
                  </Button>
                )}
                {onClearData && (
                  <Button
                    variant={confirmClearData ? "filled" : "glass"}
                    size="small"
                    data-destructive={confirmClearData ? "true" : undefined}
                    disabled={busy || !hasData}
                    onClick={() => {
                      if (confirmClearData) {
                        void Promise.resolve(onClearData()).finally(() => setConfirmClearData(false));
                      } else {
                        setConfirmClearData(true);
                      }
                    }}
                  >
                    {confirmClearData ? "再次点击确认清空" : "清空本地数据"}
                  </Button>
                )}
              </div>
            </div>
          </section>
        )}
      </div>
    </Modal>
  );
}
