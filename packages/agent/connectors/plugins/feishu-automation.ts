import type { ConnectorManager } from "../connector-manager.ts";
import type { AutomationDraftContext } from "../../automation-draft.ts";
import type { SignalFlowRuleInput, StagedActionTemplate } from "../../protocol.ts";

export interface AutomationDraftFeishuSchemaHint {
  urlOrToken: string;
  endpointId?: string;
  title?: string;
  tableId?: string;
  viewId?: string;
  fields: Array<{ fieldName: string; options?: string[] }>;
}

export interface FeishuDraftHints {
  feishuBitableSchema?: AutomationDraftFeishuSchemaHint;
}

const FEISHU_URL_RE = /https?:\/\/[^\s)）\]>]+?(?:feishu\.cn|larksuite\.com)\/(?:base|wiki)\/[^\s)）\]>]+/i;

export function extractFeishuBitableUrlFromText(prompt: string): string | undefined {
  const m = prompt.match(FEISHU_URL_RE);
  return m?.[0]?.replace(/[。，,;；]+$/, "");
}

export async function inspectFeishuDraft(connectors:ConnectorManager, prompt:string):Promise<FeishuDraftHints> {
  const feishuUrl = extractFeishuBitableUrlFromText(prompt);
  let feishuBitableSchema: AutomationDraftFeishuSchemaHint | undefined;
  if (feishuUrl) {
    try {
      const accounts = (await connectors.listEndpointSummaries("feishu")).map(item => item.endpoint).filter(ep => ep.enabled);
      if (accounts.length !== 1) return {};
      const inspected = await connectors.inspectFeishuBitableSchema({
        urlOrToken: feishuUrl, endpointId: accounts[0]!.id,
        sampleCount: 3,
      });
      if (inspected.ok) {
        feishuBitableSchema = {
          urlOrToken: feishuUrl,
          endpointId: inspected.endpointId,
          ...(inspected.title ? { title: inspected.title } : {}),
          tableId: inspected.activeTableId,
          ...(inspected.activeViewId ? { viewId: inspected.activeViewId } : {}),
          fields: inspected.fields.map((f) => ({
            fieldName: f.fieldName,
            ...(f.options?.length ? { options: f.options } : {}),
          })),
        };
      }
    } catch {
      // Non-fatal: continue drafting without live schema
    }
  }
  return feishuBitableSchema ? {feishuBitableSchema} : {};
}

export function draftFeishuSource(trimmed:string, ctx:AutomationDraftContext) {
  const feishuUrl = extractFeishuBitableUrlFromText(trimmed) ?? ctx.feishuBitableSchema?.urlOrToken;
  const active = ctx.connectors.filter(c => c.endpoint.platform === "feishu" && c.endpoint.enabled && c.binding.enabled);
  const feishuConnector = new Set(active.map(c => c.endpoint.id)).size === 1 ? active[0] : undefined;

  const warnings:string[] = [];
  const schema = ctx.feishuBitableSchema;
  const schemaFieldNames = schema?.fields.map((f) => f.fieldName) ?? [];

  if (feishuUrl || /多维表格|飞书表格|bitable/i.test(trimmed)) {
    if (!feishuUrl) {
      warnings.push("可点「转手工微调」粘贴飞书多维表格链接，或直接「交给伙伴对话配置」。");
    }
    if (!feishuConnector && !schema?.endpointId && active.length) {
      warnings.push("存在多个飞书账号，请先选择目标账号。");
    } else if (!feishuConnector && !schema?.endpointId) {
      warnings.push("尚未检测到已启用的飞书连接器，启用前请先在「外部连接」中绑定飞书。");
    }
    const source: SignalFlowRuleInput["source"] = {
      kind: "feishu_bitable",
      ...(schema?.endpointId || feishuConnector?.endpoint.id ? { endpointId: schema?.endpointId ?? feishuConnector?.endpoint.id } : {}),
      urlOrToken: feishuUrl || "",
      ...(schema?.tableId ? { tableId: schema.tableId } : {}),
      ...(schema?.viewId ? { viewId: schema.viewId } : {}),
      pollIntervalSec: 180,
      seedExisting: true,
    };
    const triggerLabel = schema?.title ? `飞书多维表格「${schema.title}」（每 3 分钟增量）` : "飞书多维表格（每 3 分钟增量）";
    return {
      source, triggerLabel, warnings, schemaFieldNames, hasUrl:Boolean(feishuUrl),
      title:schema?.title, taskText:trimmed.replace(FEISHU_URL_RE,""),
    };
  }
}

export function draftFeishuWriteBack(source:SignalFlowRuleInput["source"], trimmed:string, schemaFieldNames:string[]): StagedActionTemplate[] {
  const stagedActionTemplates:StagedActionTemplate[] = [];
  if (source.kind === "feishu_bitable" && /回写|写回|更新状态|改成|改为/i.test(trimmed)) {
    const targetStatusMatch = trimmed.match(/(?:改成|改为|更新为|更新成|变为)\s*[「"']?([^\s，,。；;」"']+)[」"']?/i);
    const statusField = schemaFieldNames.find((f) => /状态|status|进度/i.test(f)) ?? "状态";
    const noteField = schemaFieldNames.find((f) => /说明|结论|备注|回复|处理/i.test(f)) ?? "处理说明";
    stagedActionTemplates.push({
      actionType: "feishu_bitable_update",
      title: `回写飞书表格（${statusField} → ${targetStatusMatch?.[1] || "待验证"}）`,
      paramsTemplate: {
        urlOrToken: "{{originRef.urlOrToken}}",
        tableId: "{{originRef.tableId}}",
        recordId: "{{originRef.recordId}}",
        fields: {
          [statusField]: targetStatusMatch?.[1] || "待验证",
          [noteField]: "{{summary}}",
        },
      },
      defaultSelected: true,
    });
  }
  return stagedActionTemplates;
}
