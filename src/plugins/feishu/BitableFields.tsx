import { invoke } from "@tauri-apps/api/core";
import { useState } from "react";
import { Button, CapsuleSelect } from "../../../packages/ui/index.js";
import { useI18n } from "../../shared/i18n";
import type { AutomationFieldsProps } from "../automation-fields";

export function BitableFields({ source, setSource, advanced, endpoints, setManualError, suggestTitle, addFilter }: AutomationFieldsProps) {
  const { tr } = useI18n();
  const { urlOrToken: feishuUrl = "", endpointId: feishuEndpointId = "",
    tableId: feishuTableId = "", viewId: feishuViewId = "" } = source?.kind === "feishu_bitable" ? source : {};
  const update = (patch: Partial<Extract<NonNullable<typeof source>, {kind:"feishu_bitable"}>>) => {
    setSource({kind:"feishu_bitable", urlOrToken:"", ...(source?.kind === "feishu_bitable" ? source : {}), ...patch});
  };
  const feishuEndpoints = endpoints.filter(ep => ep.platform === "feishu" && ep.enabled);
  const selectedFeishuEndpoint = feishuEndpoints.find(ep => ep.id === feishuEndpointId);
  const [inspectedFields, setInspectedFields] = useState<Array<{ fieldName: string; type?: number }>>([]);
  const [inspecting, setInspecting] = useState(false);

  const handleInspectFeishu = async () => {
    if (!feishuUrl.trim()) {
      setManualError(tr("请先粘贴飞书多维表格或知识库表格链接。", "Please paste a Feishu Bitable or Wiki table URL first."));
      return;
    }
    if (feishuEndpointId ? !selectedFeishuEndpoint : feishuEndpoints.length !== 1) {
      setManualError(tr("请先选择飞书账号。", "Select a Feishu account first."));
      return;
    }
    setInspecting(true);
    setManualError(null);
    try {
      const res = await invoke<{
        ok: boolean;
        title?: string;
        tableId?: string;
        viewId?: string;
        fields?: Array<{ fieldName: string; type?: number }>;
        guidance?: { message?: string };
      }>("agent_workspace_rpc", { method: "feishu_bitable_inspect", args: {
        endpointId: feishuEndpointId || feishuEndpoints[0]?.id,
        urlOrToken: feishuUrl.trim(),
        ...(feishuTableId.trim() ? { tableId: feishuTableId.trim() } : {}),
      }});
      if (!res.ok) {
        setManualError(res.guidance?.message || tr("无法读取表格结构，请确认飞书已授权多维表格只读权限。", "Unable to read table schema. Please make sure Feishu has read-only permission for Bitable."));
        return;
      }
      update({tableId: feishuTableId || res.tableId, viewId: feishuViewId || res.viewId});
      if (res.title) {
        suggestTitle(res.title);
      }
      setInspectedFields(res.fields ?? []);
    } catch (err) {
      setManualError(String(err));
    } finally {
      setInspecting(false);
    }
  };

  if (advanced) return (
    <div className="pp-auto-modal-grid">
      <div className="pp-onboard-field">
        <label className="pp-onboard-label" htmlFor="auto-adv-table-id">
          {tr("指定数据表 ID", "Table ID")}
          <span className="pp-onboard-optional">{tr("选填", "Optional")}</span>
        </label>
        <input
          id="auto-adv-table-id"
          type="text"
          className="pp-onboard-input"
          value={feishuTableId}
          placeholder={tr("留空自动识别", "Auto-detect if empty")}
          onChange={(e) => update({ tableId: e.target.value })}
        />
      </div>
      <div className="pp-onboard-field">
        <label className="pp-onboard-label" htmlFor="auto-adv-view-id">
          {tr("指定视图 ID", "View ID")}
          <span className="pp-onboard-optional">{tr("选填", "Optional")}</span>
        </label>
        <input
          id="auto-adv-view-id"
          type="text"
          className="pp-onboard-input"
          value={feishuViewId}
          placeholder={tr("留空拉取全表", "Fetch entire table if empty")}
          onChange={(e) => update({ viewId: e.target.value })}
        />
      </div>
    </div>
  );
  return (
    <>
      <div className="pp-auto-trigger-input-row">
        <input
          type="text"
          className="pp-onboard-input"
          value={feishuUrl}
          placeholder={tr(
            "粘贴飞书多维表格或知识库表格链接（https://xxx.feishu.cn/base/...）",
            "Paste a Feishu Bitable or Wiki table URL (https://xxx.feishu.cn/base/...)",
          )}
          onChange={(e) => update({ urlOrToken: e.target.value })}
        />
        <Button
          type="button"
          variant="glass"
          size="small"
          disabled={inspecting || !feishuUrl.trim()}
          onClick={() => { void handleInspectFeishu(); }}
        >
          {inspecting ? tr("探测中…", "Inspecting…") : tr("探测表头", "Inspect Fields")}
        </Button>
      </div>

      {(feishuEndpoints.length > 1 || Boolean(feishuEndpointId && !selectedFeishuEndpoint)) && (
        <CapsuleSelect
          aria-label={tr("飞书连接", "Feishu connection")}
          className="pp-onboard-select"
          variant="compact"
          selectedLabel={selectedFeishuEndpoint
            ? tr("飞书 · {label}", "Feishu · {label}", { label: selectedFeishuEndpoint.label })
            : tr("选择飞书连接", "Select Feishu connection")}
          value={feishuEndpointId}
          onChange={(e) => update({ endpointId: e.target.value })}
        >
          <option value="">{tr("选择飞书连接", "Select Feishu connection")}</option>
          {feishuEndpoints.map((ep) => (
            <option key={ep.id} value={ep.id}>{tr("飞书 · {label}", "Feishu · {label}", { label: ep.label })}</option>
          ))}
        </CapsuleSelect>
      )}

      {inspectedFields.length > 0 && (
        <div className="pp-auto-field-chips">
          <span className="pp-auto-field-chips-label">{tr("点击字段添加筛选：", "Click a field to add filter:")}</span>
          {inspectedFields.slice(0, 10).map((f) => (
            <button
              key={f.fieldName}
              type="button"
              className="pp-auto-field-chip"
              onClick={() => addFilter(f.fieldName)}
            >
              + {f.fieldName}
            </button>
          ))}
        </div>
      )}
    </>
  );
}
