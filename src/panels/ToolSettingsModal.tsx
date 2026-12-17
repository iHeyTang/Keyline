import { useEffect, useMemo, useState } from "react";
import type {
  TaskProject,
  ToolDataInfo,
  ToolRegistryRecord,
  ToolScopeMode,
} from "../../packages/agent/protocol.ts";
import { Button, Modal, Switch } from "../../packages/ui/index.js";
import { effectiveToolScopeMode } from "../shared/capability-scope";
import { useI18n } from "../shared/i18n";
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

const SCOPE_HINTS: Record<ToolScopeMode, { zh: string; en: string }> = {
  project: {
    zh: "仅在所选项目的工具箱与会话中展示，适合与单一仓库强绑定的工具。",
    en: "Shown only in the selected project's toolbox and sessions. Best for tools tied to a single repository.",
  },
  project_bound: {
    zh: "所有项目共用工具代码，但每个项目拥有各自隔离的本地数据目录。",
    en: "Shared tool code across all projects, with an isolated local data directory for each project.",
  },
  global: {
    zh: "不绑定具体项目，固定显示在日常通用工具栏中随时使用。",
    en: "Not bound to any project; always available in your General tools bar.",
  },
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
  const { tr } = useI18n();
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
    ? tr("{count} 文件 · {size}", dataInfo!.fileCount === 1 ? "{count} file · {size}" : "{count} files · {size}", {
      count: dataInfo!.fileCount,
      size: formatBytesCompact(dataInfo!.bytes),
    })
    : tr("暂无数据", "No data");

  return (
    <Modal
      open
      className="agent-form-modal tool-settings-modal"
      title={tr("「{title}」设置", '"{title}" Settings', { title: tool.title })}
      description={tool.description || (isBuiltin ? tr("管理此内置工具的显示与启停状态。", "Manage visibility and enabled status for this built-in tool.") : tr("管理此工具的开关、适用范围与本地数据。", "Manage toggles, scope, and local data for this tool."))}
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
                {tr("删除工具…", "Delete Tool…")}
              </Button>
            )}
          </div>
          <Button variant="filled" size="small" disabled={busy} onClick={onClose}>
            {tr("完成", "Done")}
          </Button>
        </div>
      )}
    >
      <div className="tool-settings-body">
        <section className="tool-settings-section">
          <div className="tool-settings-section-head">
            <span className="tool-settings-section-title">{tr("基础", "General")}</span>
          </div>
          <div className="tool-settings-card">
            <label className="tool-settings-row">
              <span className="tool-settings-row-copy">
                <span className="tool-settings-row-label">{tr("启用工具", "Enable Tool")}</span>
                <span className="tool-settings-row-desc">{tr("停用后将从工具栏与闪派候选中隐藏", "When disabled, hidden from the toolbar and Quick Dispatch")}</span>
              </span>
              <Switch
                checked={tool.enabled}
                disabled={busy}
                onChange={(e) => { void onToggleEnabled(e.target.checked); }}
              />
            </label>

            <label className="tool-settings-row" data-disabled={(!tool.enabled) || undefined}>
              <span className="tool-settings-row-copy">
                <span className="tool-settings-row-label">{tr("在闪派中可见", "Show in Quick Dispatch")}</span>
                <span className="tool-settings-row-desc">{tr("允许通过闪派 / Launcher 快速唤起", "Allow quick access via Quick Dispatch / Launcher")}</span>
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
                  <span className="tool-settings-row-label">{tr("置顶到列表顶部", "Pin to Top")}</span>
                  <span className="tool-settings-row-desc">{tr("固定在日常工具列表最上方", "Keep pinned at the top of your General tools list")}</span>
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
              <span className="tool-settings-section-title">{tr("适用范围", "Scope")}</span>
            </div>
            <div className="tool-settings-card">
              <div className="tool-settings-scope-block">
                <div className="tool-settings-scope-tabs" role="radiogroup" aria-label={tr("工具适用范围", "Tool scope")}>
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
                    {tr("指定项目", "Specific Project")}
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
                    {tr("所有项目复用", "Shared Across Projects")}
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
                    {tr("日常通用", "General")}
                  </button>
                </div>
                <p className="tool-settings-scope-hint">{tr(SCOPE_HINTS[scopeMode].zh, SCOPE_HINTS[scopeMode].en)}</p>
              </div>

              {scopeMode === "project" && activeProjects.length > 0 && (
                <div className="tool-settings-row">
                  <span className="tool-settings-row-label">{tr("归属项目", "Project")}</span>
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
                      aria-label={tr("归属项目", "Project")}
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
                    <span className="tool-settings-row-label">{tr("复用改造", "Make Reusable")}</span>
                    <span className="tool-settings-row-desc">{tr("移除硬编码路径，改造成通用小工具", "Remove hardcoded paths and convert into a reusable Micro-Tool")}</span>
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
                    {tr("让伙伴改造…", "Ask Partner to Refactor…")}
                  </Button>
                </div>
              )}
            </div>
          </section>
        )}

        {!isBuiltin && (
          <section className="tool-settings-section">
            <div className="tool-settings-section-head">
              <span className="tool-settings-section-title">{dataScopeLabel || tr("本地数据与文件", "Local Data & Files")}</span>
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
                    {tr("打开源码目录", "Open Source Folder")}
                  </Button>
                )}
                {onRevealData && (
                  <Button
                    variant="glass"
                    size="small"
                    disabled={busy}
                    onClick={() => { void onRevealData(); }}
                  >
                    {tr("打开数据目录", "Open Data Folder")}
                  </Button>
                )}
                {onExport && (
                  <Button
                    variant="glass"
                    size="small"
                    disabled={busy}
                    onClick={() => { void onExport(); }}
                  >
                    {tr("导出 .ktool", "Export .ktool")}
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
                    {confirmClearData ? tr("再次点击确认清空", "Click Again to Clear") : tr("清空本地数据", "Clear Local Data")}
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
