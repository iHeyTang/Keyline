import { useEffect, useState } from "react";
import type {
  ToolDataInfo,
  ToolRegistryRecord,
} from "../../packages/agent/protocol.ts";
import { Button, Modal, Switch } from "../../packages/ui/index.js";
import { useI18n } from "../shared/i18n";
import { formatBytesCompact } from "./MicroToolModals";

export interface ToolSettingsModalProps {
  open: boolean;
  tool: ToolRegistryRecord | null;
  dataInfo: ToolDataInfo | null;
  busy: boolean;
  pinned?: boolean;
  onClose: () => void;
  onTogglePinned?: () => void;
  onToggleEnabled: (enabled: boolean) => Promise<void> | void;
  onToggleLauncher: (visible: boolean) => Promise<void> | void;
  onRevealSource?: () => Promise<void> | void;
  onRevealData?: () => Promise<void> | void;
  onClearData?: () => Promise<void> | void;
  onExport?: () => Promise<void> | void;
  onRequestDelete?: () => void;
}

export function ToolSettingsModal({
  open,
  tool,
  dataInfo,
  busy,
  pinned,
  onClose,
  onTogglePinned,
  onToggleEnabled,
  onToggleLauncher,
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

  if (!open || !tool) return null;

  const isBuiltin = tool.sourceKind === "builtin";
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
      description={tool.description || (isBuiltin ? tr("管理此内置工具的显示与启停状态。", "Manage visibility and enabled status for this built-in tool.") : tr("管理工具开关与本地数据。", "Manage tool settings and local data."))}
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
                  <span className="tool-settings-row-desc">{tr("固定在工具列表最上方", "Pin to the top of your tools list")}</span>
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

        {!isBuiltin && (
          <section className="tool-settings-section">
            <div className="tool-settings-section-head">
              <span className="tool-settings-section-title">{tr("本地数据与文件", "Local Data & Files")}</span>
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
